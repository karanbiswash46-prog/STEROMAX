```javascript
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;

// HTTP Health Check (keeps Render live)
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "online", engine: "SteroMax 3D WS Server" }));
});

const wss = new WebSocketServer({ server });

// rooms: Map<worldId, Map<uid, { ws, state }>>
const rooms = new Map();

function getRoom(worldId) {
  if (!rooms.has(worldId)) rooms.set(worldId, new Map());
  return rooms.get(worldId);
}

function broadcastRoom(worldId, payload, excludeUid = null) {
  const room = rooms.get(worldId);
  if (!room) return;
  const msg = JSON.stringify(payload);
  for (const [uid, client] of room.entries()) {
    if (uid !== excludeUid && client.ws.readyState === 1) {
      client.ws.send(msg);
    }
  }
}

wss.on("connection", (ws) => {
  let myWorldId = null;
  let myUid = null;

  ws.on("message", (raw) => {
    let data;
    try { data = JSON.parse(raw.toString()); } catch { return; }

    // 1. Live Ping-Pong for accurate MS meter
    if (data.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", t: data.t }));
      return;
    }

    // 2. Join 3D World Room
    if (data.type === "join" && data.worldId && data.uid) {
      myWorldId = String(data.worldId);
      myUid = String(data.uid);
      const room = getRoom(myWorldId);

      const initialState = {
        uid: myUid,
        name: data.name || "Player",
        x: Number(data.x) || 0,
        y: Number(data.y) || 2,
        z: Number(data.z) || 0,
        rotY: Number(data.rotY) || 0,
        moving: false,
        avatar: data.avatar || {}
      };
      room.set(myUid, { ws, state: initialState });

      // Send full room snapshot to newly joined player
      const players = {};
      for (const [uid, c] of room.entries()) players[uid] = c.state;
      ws.send(JSON.stringify({ type: "snapshot", players }));

      // Notify others in the same 3D world
      broadcastRoom(myWorldId, { type: "player_join", player: initialState }, myUid);
      return;
    }

    // 3. Real-Time Movement Sync (20Hz)
    if (data.type === "move" && myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      const me = room && room.get(myUid);
      if (!me) return;

      me.state.x = Number(data.x) || 0;
      me.state.y = Number(data.y) || 0;
      me.state.z = Number(data.z) || 0;
      me.state.rotY = Number(data.rotY) || 0;
      me.state.moving = !!data.moving;
      if (data.avatar) me.state.avatar = data.avatar;

      broadcastRoom(myWorldId, {
        type: "player_move",
        uid: myUid,
        x: me.state.x,
        y: me.state.y,
        z: me.state.z,
        rotY: me.state.rotY,
        moving: me.state.moving
      }, myUid);
    }
  });

  ws.on("close", () => {
    if (myWorldId && myUid) {
      const room = rooms.get(myWorldId);
      if (room) {
        room.delete(myUid);
        broadcastRoom(myWorldId, { type: "player_leave", uid: myUid });
        if (room.size === 0) rooms.delete(myWorldId);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`SteroMax Multiplayer Server running on port ${PORT}`);
});
```
