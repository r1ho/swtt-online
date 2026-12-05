import gameModule from './src/game.js';
import configModule from './src/config.js';

const {
  Room,
  GameError,
  makeId,
  normalizeCode,
  CODE_ALPHABET,
} = gameModule;
const {
  CHARACTERS,
  TILES,
  CARDS,
  INITIAL_POINTS,
  MAX_PLAYERS,
} = configModule;

const GLOBAL_ROOM_NAME = 'swtt-global';
const jsonHeaders = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-cache, must-revalidate',
};

if (typeof addEventListener === 'function') {
  addEventListener('unhandledrejection', (event) => {
    console.error('Unhandled rejection in Worker:', event.reason);
    event.preventDefault();
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: jsonHeaders,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/config') {
      return json({
        characters: CHARACTERS,
        tiles: TILES,
        cards: CARDS,
        initialPoints: INITIAL_POINTS,
        maxPlayers: MAX_PLAYERS,
      });
    }
    if (
      url.pathname === '/ws' ||
      url.pathname === '/healthz' ||
      url.pathname.startsWith('/api/rooms/')
    ) {
      const id = env.ROOMS.idFromName(GLOBAL_ROOM_NAME);
      return env.ROOMS.get(id).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

export class GameRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.rooms = new Map();
    this.cleanupTimers = new Map();
    this.sockets = new Map();
    this.roomSockets = new Map();
    this.socketSeq = 0;
    this.persistTimer = null;
    this.pendingStateTimers = new Map();
    this.pendingStates = new Map();
    this.io = {
      to: (code) => ({
        emit: (event, payload) => this.broadcast(code, event, payload),
      }),
      sockets: { sockets: this.sockets },
    };
    if (this.state?.blockConcurrencyWhile) {
      this.state.blockConcurrencyWhile(async () => {
        try {
          await this.restoreRooms();
        } catch (error) {
          console.error('Room restore failed:', error);
        }
      });
    }
  }

  serializeRoom(room) {
    const data = {};
    for (const key of [
      'code',
      'createdAt',
      'status',
      'hostId',
      'turnIndex',
      'round',
      'phase',
      'lastDice',
      'lastMove',
      'lastEffect',
      'winnerIds',
      'logs',
      'loans',
      'decks',
      'bladeUsed',
      'seq',
    ]) {
      data[key] = room[key];
    }
    data.players = room.players.map((player) => ({
      ...player,
      socketId: null,
      online: false,
      _disconnectTimer: null,
      _hostTimer: null,
    }));
    data.spectators = room.spectators.map((spectator) => ({
      ...spectator,
      socketId: null,
      online: false,
      _disconnectTimer: null,
    }));
    data.activeBonds = [...room.activeBonds];
    return data;
  }

  restoreRoom(data) {
    const room = Object.assign(Object.create(Room.prototype), data);
    room.io = this.io;
    room.players = (data.players || []).map((player) => ({
      ...player,
      socketId: null,
      online: false,
      autoPlaying: false,
      _disconnectTimer: null,
      _hostTimer: null,
    }));
    room.spectators = (data.spectators || []).map((spectator) => ({
      ...spectator,
      socketId: null,
      online: false,
      _disconnectTimer: null,
    }));
    room.activeBonds = new Set(data.activeBonds || []);
    room.autoRollTimer = null;
    room._pendingResolve = null;
    if (room.pending) {
      room.pending = null;
      room.log('房间恢复，未完成的操作已取消', 'info');
    }
    if (room.status === 'playing' && ['startRoll', 'rolling', 'resolving', 'ending'].includes(room.phase)) {
      room.phase = 'awaitRoll';
      room.lastDice = null;
      room.lastMove = null;
    }
    return room;
  }

  async restoreRooms() {
    if (!this.state?.storage) return;
    const saved = await this.state.storage.get('rooms');
    if (!Array.isArray(saved)) return;
    for (const item of saved) {
      if (!item?.code || !item.room) continue;
      const room = this.restoreRoom(item.room);
      this.rooms.set(room.code, room);
      if (room.status === 'playing' && room.phase === 'awaitRoll') {
        room.scheduleAutoRoll();
      }
    }
  }

  schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistRooms().catch((error) => {
        console.error('Room persist failed:', error);
      });
    }, 600);
    this.persistTimer.unref?.();
  }

  async persistRooms() {
    if (!this.state?.storage) return;
    const data = [];
    for (const [code, room] of this.rooms) {
      data.push({ code, room: this.serializeRoom(room) });
    }
    await this.state.storage.put('rooms', data);
  }

  broadcast(code, event, payload) {
    if (event === 'room:state') {
      this.pendingStates.set(code, payload);
      if (!this.pendingStateTimers.has(code)) {
        const timer = setTimeout(() => {
          this.pendingStateTimers.delete(code);
          const next = this.pendingStates.get(code);
          this.pendingStates.delete(code);
          if (next) this.sendState(code, next);
        }, 30);
        timer.unref?.();
        this.pendingStateTimers.set(code, timer);
      }
      this.schedulePersist();
      return;
    }
    this.cancelStateBroadcast(code);
    this.sendEvent(code, event, payload);
    this.schedulePersist();
  }

  sendState(code, payload) {
    this.sendEvent(code, 'room:state', payload);
  }

  sendEvent(code, event, payload) {
    const members = this.roomSockets.get(code);
    if (!members) return;
    for (const socket of members) socket.emit(event, payload);
  }

  cancelStateBroadcast(code) {
    const timer = this.pendingStateTimers.get(code);
    if (timer) {
      clearTimeout(timer);
      this.pendingStateTimers.delete(code);
    }
    this.pendingStates.delete(code);
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      if (request.headers.get('Upgrade') === 'websocket' && url.pathname === '/ws') {
        return this.acceptWebSocket();
      }
      if (url.pathname === '/healthz') {
        return json({ ok: true, rooms: this.rooms.size });
      }
      if (url.pathname.startsWith('/api/rooms/')) {
        const code = normalizeCode(decodeURIComponent(url.pathname.slice('/api/rooms/'.length)));
        const room = this.rooms.get(code);
        if (!room) return json({ error: '房间不存在' }, 404);
        return json({
          code,
          status: room.status,
          playerCount: room.players.length,
          onlineCount: room.players.filter((p) => p.online).length,
          spectatorCount: room.spectators.length,
          spectatorLimit: 5,
          maxPlayers: MAX_PLAYERS,
          availableCharacters: room.availableCharacters(),
          hostName: room.playerById(room.hostId)?.name || '',
        });
      }
      return new Response('Not found', { status: 404 });
    } catch (error) {
      console.error('GameRoom fetch failed:', error);
      return new Response('Room error', { status: 500 });
    }
  }

  acceptWebSocket() {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const socket = this.createSocket(server);
    server.addEventListener('message', (event) => {
      this.receive(socket, event.data);
    });
    server.addEventListener('close', () => {
      this.closeSocket(socket);
    });
    server.addEventListener('error', () => {
      this.closeSocket(socket);
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  createSocket(ws) {
    this.socketSeq += 1;
    const socket = {
      id: `ws-${this.socketSeq}`,
      ws,
      data: {},
      handlers: new Map(),
      connected: true,
      rooms: new Set(),
      on: (event, handler) => {
        socket.handlers.set(event, handler);
      },
      emit: (event, payload) => {
        if (!socket.connected) return;
        try {
          ws.send(JSON.stringify({ event, data: payload ?? null }));
        } catch {
          socket.connected = false;
        }
      },
      join: (code) => {
        socket.rooms.add(code);
        if (!this.roomSockets.has(code)) this.roomSockets.set(code, new Set());
        this.roomSockets.get(code).add(socket);
      },
      leave: (code) => {
        socket.rooms.delete(code);
        const members = this.roomSockets.get(code);
        if (members) {
          members.delete(socket);
          if (members.size === 0) this.roomSockets.delete(code);
        }
      },
    };
    this.sockets.set(socket.id, socket);
    this.installHandlers(socket);
    return socket;
  }

  receive(socket, raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message.event !== 'string') return;
    const handler = socket.handlers.get(message.event);
    if (!handler) return;
    const ack = message.ack == null
      ? undefined
      : (payload) => this.sendAck(socket, message.ack, payload);
    try {
      handler(message.data, ack);
    } catch (error) {
      this.sendError(socket, error);
    }
  }

  sendAck(socket, id, payload) {
    try {
      socket.ws.send(JSON.stringify({ ack: id, data: payload ?? null }));
    } catch {
      // The connection may already be closed.
    }
  }

  closeSocket(socket) {
    if (!socket.connected) return;
    socket.connected = false;
    this.sockets.delete(socket.id);
    const disconnect = socket.handlers.get('disconnect');
    if (disconnect) {
      try {
        disconnect();
      } catch (error) {
        console.error(error);
      }
    }
    for (const code of [...socket.rooms]) socket.leave(code);
  }

  makeCode() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      let code = '';
      for (let i = 0; i < 4; i += 1) {
        code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('无法生成房间码');
  }

  getSocketRoom(socket) {
    const code = socket.data.code;
    if (!code) throw new GameError('你还没有加入房间');
    const room = this.rooms.get(code);
    if (!room) throw new GameError('房间已关闭');
    const player = room.playerById(socket.data.playerId);
    if (!player || player.token !== socket.data.token) {
      throw new GameError('座位信息已失效');
    }
    if (player.socketId !== socket.id) {
      throw new GameError('你的座位已在其他窗口重新连接');
    }
    return { room, player };
  }

  bindSocket(socket, room, player) {
    socket.data.code = room.code;
    socket.data.playerId = player.id;
    socket.data.token = player.token;
    player.socketId = socket.id;
    socket.join(room.code);
  }

  bindSpectatorSocket(socket, room, spectator) {
    socket.data.code = room.code;
    socket.data.spectatorId = spectator.id;
    socket.data.token = spectator.token;
    spectator.socketId = socket.id;
    socket.join(room.code);
  }

  getSocketSpectator(socket) {
    const code = socket.data.code;
    if (!code) throw new GameError('你还没有加入房间');
    const room = this.rooms.get(code);
    if (!room) throw new GameError('房间已关闭');
    const spectator = room.spectatorById(socket.data.spectatorId);
    if (!spectator || spectator.token !== socket.data.token) {
      throw new GameError('观战信息已失效');
    }
    if (spectator.socketId !== socket.id) {
      throw new GameError('你的观战席位已在其他窗口重新连接');
    }
    return { room, spectator };
  }

  scheduleRoomCleanup(room) {
    if (this.cleanupTimers.has(room.code)) return;
    const timer = setTimeout(() => {
      this.cleanupTimers.delete(room.code);
      const current = this.rooms.get(room.code);
      if (!current) return;
      if (
        current.players.every((p) => !p.online) &&
        current.spectators.every((s) => !s.online)
      ) {
        this.rooms.delete(room.code);
        this.broadcast(room.code, 'room:closed');
      }
    }, 30 * 60 * 1000);
    timer.unref?.();
    this.cleanupTimers.set(room.code, timer);
  }

  clearRoomCleanup(code) {
    const timer = this.cleanupTimers.get(code);
    if (timer) {
      clearTimeout(timer);
      this.cleanupTimers.delete(code);
    }
  }

  sendError(socket, error) {
    const message = error instanceof GameError ? error.message : '操作失败';
    if (!(error instanceof GameError)) console.error(error);
    socket.emit('toast', { type: 'error', message });
  }

  installHandlers(socket) {
    socket.on('room:create', (payload, ack) => {
      try {
        const character = CHARACTERS.find((c) => c.key === payload?.charKey);
        if (!character) throw new GameError('请选择一个角色');
        const code = this.makeCode();
        const room = new Room(code, this.io, character);
        const host = room.players[0];
        this.rooms.set(code, room);
        this.bindSocket(socket, room, host);
        this.clearRoomCleanup(code);
        room.broadcast();
        ack?.({
          ok: true,
          code,
          playerId: host.id,
          token: host.token,
          state: room.publicState(),
        });
      } catch (error) {
        if (!(error instanceof GameError)) console.error(error);
        ack?.({ ok: false, error: error.message || '创建失败' });
      }
    });

    socket.on('room:join', (payload, ack) => {
      try {
        const code = normalizeCode(payload?.code);
        const room = this.rooms.get(code);
        if (!room) throw new GameError('房间不存在');
        const wantsSpectate = Boolean(payload?.spectate) || room.status !== 'waiting';
        if (wantsSpectate) {
          const spectator = room.addSpectator();
          this.clearRoomCleanup(code);
          this.bindSpectatorSocket(socket, room, spectator);
          room.broadcast();
          ack?.({
            ok: true,
            spectator: true,
            code,
            spectatorId: spectator.id,
            token: spectator.token,
            state: room.publicState(),
          });
          return;
        }
        const character = CHARACTERS.find((c) => c.key === payload?.charKey);
        if (!character) throw new GameError('请填写房间码并选择角色');
        const player = room.addPlayer(character);
        this.clearRoomCleanup(code);
        this.bindSocket(socket, room, player);
        room.broadcast();
        ack?.({
          ok: true,
          code,
          playerId: player.id,
          token: player.token,
          state: room.publicState(),
        });
      } catch (error) {
        if (!(error instanceof GameError)) console.error(error);
        ack?.({ ok: false, error: error.message || '加入失败' });
      }
    });

    socket.on('room:rejoin', (payload, ack) => {
      try {
        const code = normalizeCode(payload?.code);
        const room = this.rooms.get(code);
        if (!room) throw new GameError('房间已关闭');
        const spectator = room.spectatorByToken(payload?.token);
        if (spectator) {
          this.clearRoomCleanup(code);
          this.bindSpectatorSocket(socket, room, spectator);
          spectator.online = true;
          if (spectator._disconnectTimer) {
            clearTimeout(spectator._disconnectTimer);
            spectator._disconnectTimer = null;
          }
          room.log(`${spectator.name} 重新连接观战`, 'system');
          room.broadcast();
          ack?.({
            ok: true,
            spectator: true,
            code,
            spectatorId: spectator.id,
            token: spectator.token,
            state: room.publicState(),
          });
          return;
        }
        const player = room.restorePlayer(payload?.token);
        this.clearRoomCleanup(code);
        this.bindSocket(socket, room, player);
        player.online = true;
        if (player._disconnectTimer) {
          clearTimeout(player._disconnectTimer);
          player._disconnectTimer = null;
        }
        if (player._hostTimer) {
          clearTimeout(player._hostTimer);
          player._hostTimer = null;
        }
        room.log(`${player.name} 重新连接`, 'system');
        room.broadcast();
        ack?.({
          ok: true,
          code,
          playerId: player.id,
          token: player.token,
          state: room.publicState(),
        });
      } catch (error) {
        if (!(error instanceof GameError)) console.error(error);
        ack?.({ ok: false, error: error.message || '重连失败' });
      }
    });

    socket.on('room:state', () => {
      try {
        if (socket.data.spectatorId) {
          const { room } = this.getSocketSpectator(socket);
          socket.emit('room:state', room.publicState());
          return;
        }
        const { room } = this.getSocketRoom(socket);
        socket.emit('room:state', room.publicState());
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('room:kick', (payload) => {
      try {
        const { room, player: host } = this.getSocketRoom(socket);
        if (host.id !== room.hostId) throw new GameError('只有房主可以移出玩家');
        const target = room.playerById(payload?.playerId);
        if (!target) throw new GameError('该玩家不在房间中');
        if (target.id === host.id) throw new GameError('不能移出自己');
        target.token = makeId(24);
        const targetSocket = target.socketId
          ? this.sockets.get(target.socketId)
          : null;
        if (targetSocket) {
          targetSocket.emit('room:kicked');
          targetSocket.leave(room.code);
          targetSocket.data.code = null;
          targetSocket.data.playerId = null;
          targetSocket.data.token = null;
        }
        target.socketId = null;
        room.forfeit(target.id);
        room.broadcast();
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('room:leave', () => {
      if (socket.data.spectatorId) {
        const code = socket.data.code;
        const room = this.rooms.get(code);
        if (room) {
          room.removeSpectator(socket.data.spectatorId);
          room.broadcast();
          if (room.players.every((p) => !p.online) && room.spectators.every((s) => !s.online)) {
            this.scheduleRoomCleanup(room);
          }
        }
        socket.leave(code);
        socket.data.code = null;
        socket.data.spectatorId = null;
        socket.data.token = null;
        socket.emit('room:left');
        return;
      }
      try {
        const { room, player } = this.getSocketRoom(socket);
        const code = room.code;
        room.forfeit(player.id);
        socket.leave(code);
        socket.data.code = null;
        socket.data.playerId = null;
        socket.data.token = null;
        if (room.players.length === 0) {
          this.rooms.delete(code);
          this.clearRoomCleanup(code);
          this.schedulePersist();
        } else if (
          room.players.every((p) => !p.online) &&
          room.spectators.every((s) => !s.online)
        ) {
          this.scheduleRoomCleanup(room);
        }
        socket.emit('room:left');
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:start', () => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.start(player.id);
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:roll', () => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.roll(player.id).catch((error) => this.sendError(socket, error));
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:endTurn', () => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.endTurn(player.id).catch((error) => this.sendError(socket, error));
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:item', (payload) => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.useItem(player.id, payload?.uid, payload).catch((error) => this.sendError(socket, error));
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:sell', (payload) => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.sellTrophy(player.id, payload?.tileId).catch((error) => this.sendError(socket, error));
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:blade', (payload) => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.challengeBlade(player.id, payload?.targetId, payload?.amount)
          .catch((error) => this.sendError(socket, error));
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:borrow', (payload) => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.createLoan(player.id, payload).catch((error) => this.sendError(socket, error));
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:divine', (payload) => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.useDivine(player.id, payload?.value);
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('game:finish', () => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.finishByHost(player.id);
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('pending:respond', (payload) => {
      try {
        const { room, player } = this.getSocketRoom(socket);
        room.respond(player.id, payload?.id, payload?.value);
      } catch (error) {
        this.sendError(socket, error);
      }
    });

    socket.on('disconnect', () => {
      const code = socket.data.code;
      const spectatorId = socket.data.spectatorId;
      if (code && spectatorId) {
        const room = this.rooms.get(code);
        if (!room) return;
        const spectator = room.spectatorById(spectatorId);
        if (!spectator) return;
        if (spectator.socketId && spectator.socketId !== socket.id) return;
        spectator.socketId = null;
        spectator.online = false;
        room.broadcast();
        if (spectator._disconnectTimer) clearTimeout(spectator._disconnectTimer);
        spectator._disconnectTimer = setTimeout(() => {
          spectator._disconnectTimer = null;
          if (!spectator.online) {
            room.removeSpectator(spectator.id);
            room.broadcast();
            if (room.players.every((p) => !p.online) && room.spectators.every((s) => !s.online)) {
              this.scheduleRoomCleanup(room);
            }
          }
        }, 60 * 1000);
        spectator._disconnectTimer.unref?.();
        if (room.players.every((p) => !p.online) && room.spectators.every((s) => !s.online)) {
          this.scheduleRoomCleanup(room);
        }
        return;
      }
      const playerId = socket.data.playerId;
      if (!code || !playerId) return;
      const room = this.rooms.get(code);
      if (!room) return;
      const player = room.playerById(playerId);
      if (!player) return;
      if (player.socketId && player.socketId !== socket.id) return;
      player.socketId = null;
      player.online = false;
      room.log(`${player.name} 暂时离线`, 'system');
      room.broadcast();

      if (room.status === 'waiting') {
        if (player._disconnectTimer) clearTimeout(player._disconnectTimer);
        player._disconnectTimer = setTimeout(() => {
          player._disconnectTimer = null;
          if (!player.online) {
            try {
              room.forfeit(player.id);
            } catch (error) {
              console.error('Disconnect forfeit failed:', error);
            }
            if (room.players.length === 0) {
              this.rooms.delete(room.code);
              this.clearRoomCleanup(room.code);
              this.schedulePersist();
            }
          }
        }, 60 * 1000);
        player._disconnectTimer.unref?.();
      } else if (room.status === 'playing' && room.hostId === player.id) {
        if (player._hostTimer) clearTimeout(player._hostTimer);
        player._hostTimer = setTimeout(() => {
          player._hostTimer = null;
          if (!player.online && room.status === 'playing' && room.hostId === player.id) {
            room.transferHost();
            room.broadcast();
          }
        }, 60 * 1000);
        player._hostTimer.unref?.();
      }

      if (
        room.players.every((p) => !p.online) &&
        room.spectators.every((s) => !s.online)
      ) {
        this.scheduleRoomCleanup(room);
      }
    });
  }
}
