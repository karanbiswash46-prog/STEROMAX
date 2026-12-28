```javascript
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;

// HTTP Health Check endpoint so Render keeps the service awake and healthy
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      status: "online",
      engine: "SteroMax 3D WS Server",
      uptimeSeconds: Math.floor(process.uptime())
    })
  );
});

const wss = new WebSocketServer({ server });

// Active multiplayer rooms: Map<worldId, Map<uid, { ws, state }>>
const rooms = new Map();

function getRoom(worldId) {
  if (!rooms.has(worldId)) {
    rooms.set(worldId, new Map());
  }
  return rooms.get(worldId);
}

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
      myWorldId = String(data.worldId);
      myUid = String(data.uid);
      const room = getRoom(myWorldId);

      const initialState = {
        uid: myUid,
        name: String(data.name || "Player").slice(0, 32),
        x: Number.isFinite(Number(data.x)) ? Number(data.x) : 0,
        y: Number.isFinite(Number(data.y)) ? Number(data.y) : 2,
        z: Number.isFinite(Number(data.z)) ? Number(data.z) : 0,
        rotY: Number.isFinite(Number(data.rotY)) ? Number(data.rotY) : 0,
        moving: false,
        avatar: data.avatar && typeof data.avatar === "object" ? data.avatar : {}
      };

      room.set(myUid, { ws, state: initialState });

      // Send current room snapshot to newly joined player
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

    // 3. Real-time Movement Sync
    if (data.type === "move" && myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      const me = room ? room.get(myUid) : null;
      if (!me) return;

      me.state.x = Number.isFinite(Number(data.x)) ? Number(data.x) : me.state.x;
      me.state.y = Number.isFinite(Number(data.y)) ? Number(data.y) : me.state.y;
      me.state.z = Number.isFinite(Number(data.z)) ? Number(data.z) : me.state.z;
      me.state.rotY = Number.isFinite(Number(data.rotY)) ? Number(data.rotY) : me.state.rotY;
      me.state.moving = Boolean(data.moving);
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
          moving: me.state.moving
        },
        myUid
      );
    }
  });

  ws.on("close", () => {
    if (myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      if (room) {
        room.delete(myUid);
        broadcastRoom(myWorldId, { type: "player_leave", uid: myUid });
        if (room.size === 0) {
          rooms.delete(myWorldId);
        }
      }
    }
  });

  ws.on("error", () => {});
});

server.listen(PORT, () => {
  console.log(`SteroMax Multiplayer Server running on port ${PORT}`);
});
```
