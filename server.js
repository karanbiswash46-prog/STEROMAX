/**
 * SteroMax 3D — Authoritative WebSocket Multiplayer Server
 * Supports:
 * - Room-based 20Hz player movement, rotation & combat state sync
 * - Accurate live MS ping-pong meter
 * - Real-time PvP hits, physics knockback, stun & Block (-70% DMG)
 * - 3D Floating Chat Bubbles
 * - Remote Break-Joints Death & Respawn sync
 * - Attack / Skill / Emote animation & FX broadcast
 * - Universal Creator Room Events (Stero.net.emit -> Bosses, Announcements, Skills)
 */

const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;

// HTTP Health Check endpoint so Render keeps the Web Service healthy
const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  });
  res.end(
    JSON.stringify({
      status: "online",
      engine: "SteroMax 3D WS Server V2",
      activeRooms: rooms.size,
      uptimeSeconds: Math.floor(process.uptime())
    })
  );
});

const wss = new WebSocketServer({ server });

// Active multiplayer rooms: Map<worldId, Map<uid, { ws, state }>>
const rooms = new Map();

/**
 * Fetch or create a room map for a given 3D world ID
 */
function getRoom(worldId) {
  if (!rooms.has(worldId)) {
    rooms.set(worldId, new Map());
  }
  return rooms.get(worldId);
}

/**
 * Broadcast a JSON payload to all connected clients in a world room
 */
function broadcastRoom(worldId, payload, excludeUid = null) {
  const room = rooms.get(worldId);
  if (!room) return;
  const msg = JSON.stringify(payload);

  for (const [uid, client] of room.entries()) {
    if (uid !== excludeUid && client.ws && client.ws.readyState === 1) {
      try {
        client.ws.send(msg);
      } catch (err) {
        console.error("Broadcast error for uid", uid, err.message);
      }
    }
  }
}

/**
 * Cleanly remove a player from their current world room
 */
function removePlayerFromRoom(worldId, uid, wsInstance = null) {
  if (!worldId || !uid) return;
  const room = rooms.get(worldId);
  if (!room) return;

  const existing = room.get(uid);
  // Avoid removing a newer reconnected socket for the same UID
  if (wsInstance && existing && existing.ws !== wsInstance) return;

  room.delete(uid);
  broadcastRoom(worldId, { type: "player_leave", uid });
  if (room.size === 0) {
    rooms.delete(worldId);
  }
}

wss.on("connection", (ws) => {
  let myWorldId = null;
  let myUid = null;

  ws.on("message", (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (err) {
      return;
    }

    if (!data || typeof data !== "object") return;

    // 1. Live Ping-Pong for accurate MS meter
    if (data.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong", t: data.t }));
      } catch (err) {}
      return;
    }

    // 2. Join 3D World Room
    if (data.type === "join" && data.worldId && data.uid) {
      const nextWorldId = String(data.worldId).slice(0, 64);
      const nextUid = String(data.uid).slice(0, 64);

      // Leave previous room if player switched worlds on same socket
      if (myWorldId && (myWorldId !== nextWorldId || myUid !== nextUid)) {
        removePlayerFromRoom(myWorldId, myUid, ws);
      }

      myWorldId = nextWorldId;
      myUid = nextUid;
      const room = getRoom(myWorldId);

      const initialState = {
        uid: myUid,
        name: String(data.name || "Player").slice(0, 32),
        x: Number.isFinite(Number(data.x)) ? Number(data.x) : 0,
        y: Number.isFinite(Number(data.y)) ? Number(data.y) : 2,
        z: Number.isFinite(Number(data.z)) ? Number(data.z) : 0,
        rotY: Number.isFinite(Number(data.rotY)) ? Number(data.rotY) : 0,
        moving: false,
        grounded: true,
        blocking: false,
        alive: true,
        hp: 100,
        maxHp: 100,
        anim: "idle",
        avatar: data.avatar && typeof data.avatar === "object" ? data.avatar : {}
      };

      room.set(myUid, { ws, state: initialState });

      // Send current room snapshot to the newly joined player
      const players = {};
      for (const [uid, client] of room.entries()) {
        players[uid] = client.state;
      }

      try {
        ws.send(JSON.stringify({ type: "snapshot", players }));
      } catch (err) {}

      // Notify all other players in this world
      broadcastRoom(myWorldId, { type: "player_join", player: initialState }, myUid);
      return;
    }

    // 3. Real-time Movement & Combat Posture Sync (20Hz)
    if (data.type === "move" && myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      const me = room ? room.get(myUid) : null;
      if (!me) return;

      me.state.x = Number.isFinite(Number(data.x)) ? Number(data.x) : me.state.x;
      me.state.y = Number.isFinite(Number(data.y)) ? Number(data.y) : me.state.y;
      me.state.z = Number.isFinite(Number(data.z)) ? Number(data.z) : me.state.z;
      me.state.rotY = Number.isFinite(Number(data.rotY)) ? Number(data.rotY) : me.state.rotY;
      me.state.moving = Boolean(data.moving);
      if (typeof data.grounded === "boolean") me.state.grounded = data.grounded;
      if (typeof data.blocking === "boolean") me.state.blocking = data.blocking;
      if (typeof data.anim === "string") me.state.anim = data.anim.slice(0, 24);
      if (data.avatar && typeof data.avatar === "object") {
        me.state.avatar = data.avatar;
      }

      broadcastRoom(
        myWorldId,
        {
          type: "player_move",
          uid: myUid,
          x: me.state.x,
          y: me.state.y,
          z: me.state.z,
          rotY: me.state.rotY,
          moving: me.state.moving,
          grounded: me.state.grounded,
          blocking: me.state.blocking,
          anim: me.state.anim
        },
        myUid
      );
      return;
    }

    // 4. Real-Time 3D Floating Chat Bubbles
    if (data.type === "chat_bubble" && myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      const me = room ? room.get(myUid) : null;
      const text = String(data.text || "").trim().slice(0, 90);
      if (!me || !text) return;

      broadcastRoom(
        myWorldId,
        {
          type: "chat_bubble",
          uid: myUid,
          name: me.state.name,
          text
        },
        myUid
      );
      return;
    }

    // 5. Real-Time Multiplayer PvP Combat Hit + Knockback + Block Reduction
    if (data.type === "pvp_hit" && myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      const attacker = room ? room.get(myUid) : null;
      const targetUid = String(data.targetUid || "");
      const target = room ? room.get(targetUid) : null;
      if (!attacker || !target || targetUid === myUid || !target.state.alive) return;

      const rawDamage = Math.max(0, Math.min(100, Number(data.damage) || 10));
      const blocked = Boolean(target.state.blocking);
      const finalDamage = blocked ? Math.max(1, Math.round(rawDamage * 0.3)) : rawDamage;
      const kbScale = blocked ? 0.35 : 1.0;

      const payload = {
        type: "player_hit",
        fromUid: myUid,
        fromName: attacker.state.name,
        targetUid,
        damage: finalDamage,
        blocked,
        kbX: (Number(data.kbX) || 0) * kbScale,
        kbY: (Number(data.kbY) || 0.22) * kbScale,
        kbZ: (Number(data.kbZ) || 0) * kbScale,
        stunMs: blocked ? 180 : Math.min(2000, Math.max(0, Number(data.stunMs) || 350)),
        weapon: String(data.weapon || "Attack").slice(0, 28)
      };

      // Broadcast to everyone in the room (target takes damage/knockback; others see sparks)
      broadcastRoom(myWorldId, payload, null);
      return;
    }

    // 6. Attack / Skill / Emote Animation & FX Sync
    if (data.type === "player_anim" && myWorldId && myUid) {
      broadcastRoom(
        myWorldId,
        {
          type: "player_anim",
          uid: myUid,
          anim: String(data.anim || "katana_slash").slice(0, 28),
          fxColor: String(data.fxColor || "#00d2ff").slice(0, 16),
          x: Number(data.x) || 0,
          y: Number(data.y) || 0,
          z: Number(data.z) || 0,
          rotY: Number(data.rotY) || 0
        },
        myUid
      );
      return;
    }

    // 7. Remote Break-Joints Death & Respawn Sync
    if (data.type === "player_death" && myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      const me = room ? room.get(myUid) : null;
      if (me) {
        me.state.alive = false;
        me.state.hp = 0;
      }

      broadcastRoom(
        myWorldId,
        {
          type: "player_death",
          uid: myUid,
          x: Number(data.x) || 0,
          y: Number(data.y) || 0,
          z: Number(data.z) || 0
        },
        myUid
      );
      return;
    }

    if (data.type === "player_respawn" && myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      const me = room ? room.get(myUid) : null;
      if (me) {
        me.state.alive = true;
        me.state.hp = me.state.maxHp || 100;
        me.state.x = Number(data.x) || 0;
        me.state.y = Number(data.y) || 2;
        me.state.z = Number(data.z) || 0;
      }

      broadcastRoom(
        myWorldId,
        {
          type: "player_respawn",
          uid: myUid,
          x: Number(data.x) || 0,
          y: Number(data.y) || 2,
          z: Number(data.z) || 0
        },
        myUid
      );
      return;
    }

    // 8. Universal Creator Room Events (Stero.net.emit -> Bosses, Announcements, Custom Skills)
    if (data.type === "game_event" && myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      const me = room ? room.get(myUid) : null;
      const eventName = String(data.event || "").slice(0, 48);
      if (!eventName) return;

      broadcastRoom(
        myWorldId,
        {
          type: "game_event",
          fromUid: myUid,
          fromName: me ? me.state.name : "Player",
          event: eventName,
          payload: data.payload !== undefined ? data.payload : null
        },
        data.includeSelf ? null : myUid
      );
      return;
    }
  });

  ws.on("close", () => {
    removePlayerFromRoom(myWorldId, myUid, ws);
  });

  ws.on("error", () => {});
});

server.listen(PORT, () => {
  console.log(`SteroMax Multiplayer Server V2 running on port ${PORT}`);
});
