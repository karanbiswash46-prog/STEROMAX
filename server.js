/**
 * =============================================================================
 * SteroMax 3D — Authoritative WebSocket Multiplayer Server (V4.2 Pro Netcode)
 * =============================================================================
 * Features:
 *  - 8-Layer Anti-Cheat & DDoS Shield
 *  - 30Hz Adaptive Velocity Prediction Relay (vx, vy, vz) for Side-by-Side Sync
 *  - Authoritative Anti-Lag-Switch Position Lock (Restores last server position on drop!)
 *  - Authoritative HP + Dual-Player Low-HP Finisher Sync + 1:1 Clip Sync
 * =============================================================================
 */

const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;

const LIMITS = {
  MAX_PAYLOAD_BYTES: 32 * 1024,
  MAX_CONNS_PER_IP: 10,
  MAX_ROOM_PLAYERS: 50,
  MAX_MSGS_PER_SEC: 60,
  MAX_STRIKES_BEFORE_KICK: 10,
  WORLD_BOUND: 1500,
  MAX_BURST_SPEED: 46,
  MAX_VEL_COMPONENT: 50,
  MAX_HIT_RANGE: 9.5,
  MIN_HIT_INTERVAL_MS: 220,
  MAX_SINGLE_DAMAGE: 45,
  MAX_KNOCKBACK_XZ: 2.2,
  MAX_KNOCKBACK_Y: 1.2,
  MAX_FINISHER_THRESHOLD_PCT: 35,
  FINISHER_COOLDOWN_MS: 6000,
  MIN_CHAT_INTERVAL_MS: 800,
  MAX_EVENT_BYTES: 2048,
  MAX_AVATAR_BYTES: 4096,
  REJOIN_LOCK_WINDOW_MS: 75000
};

const ipConnCounts = new Map();
const rooms = new Map();
// Stores last server-verified position on unexpected network drop to block lag-switch teleporting
const recentDropStates = new Map();

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  });
  let totalPlayers = 0;
  for (const room of rooms.values()) totalPlayers += room.size;

  res.end(
    JSON.stringify({
      status: "online",
      engine: "SteroMax 3D WS Server V4.2 (Pro Netcode + Anti-Cheat)",
      activeRooms: rooms.size,
      activePlayers: totalPlayers,
      uptimeSeconds: Math.floor(process.uptime())
    })
  );
});

const wss = new WebSocketServer({
  server,
  maxPayload: LIMITS.MAX_PAYLOAD_BYTES
});

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) {
    return fwd.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function clampFinite(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanId(val, maxLen = 64) {
  return String(val || "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, maxLen);
}

function cleanText(val, maxLen = 64) {
  return String(val || "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function sanitizeAvatar(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  try {
    const str = JSON.stringify(raw);
    if (str.length > LIMITS.MAX_AVATAR_BYTES) return {};
    return JSON.parse(str);
  } catch (err) {
    return {};
  }
}

function getRoom(worldId) {
  if (!rooms.has(worldId)) {
    rooms.set(worldId, new Map());
  }
  return rooms.get(worldId);
}

function safeSend(ws, payload) {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(typeof payload === "string" ? payload : JSON.stringify(payload));
  } catch (err) {}
}

function broadcastRoom(worldId, payload, excludeUid = null) {
  const room = rooms.get(worldId);
  if (!room) return;
  const msg = JSON.stringify(payload);

  for (const [uid, client] of room.entries()) {
    if (uid !== excludeUid && client.ws && client.ws.readyState === 1) {
      safeSend(client.ws, msg);
    }
  }
}

function unlockFinisherPair(worldId, uidA, uidB) {
  const room = rooms.get(worldId);
  if (!room) return;
  [uidA, uidB].forEach((id) => {
    const c = id ? room.get(id) : null;
    if (c) {
      if (c.finisherTimer) {
        clearTimeout(c.finisherTimer);
        c.finisherTimer = null;
      }
      c.state.inFinisher = false;
      c.state.finisherPartner = null;
    }
  });
}

function removePlayerFromRoom(worldId, uid, wsInstance = null, isCleanLeave = false) {
  if (!worldId || !uid) return;
  const room = rooms.get(worldId);
  if (!room) return;

  const existing = room.get(uid);
  if (wsInstance && existing && existing.ws !== wsInstance) return;

  const dropKey = `${worldId}:${uid}`;
  if (existing && existing.state) {
    if (isCleanLeave) {
      recentDropStates.delete(dropKey);
    } else {
      // Save authoritative last position on sudden disconnect (Anti-Lag-Switch!)
      recentDropStates.set(dropKey, {
        x: existing.state.x,
        y: existing.state.y,
        z: existing.state.z,
        rotY: existing.state.rotY,
        hp: existing.state.hp,
        maxHp: existing.state.maxHp,
        savedAt: Date.now()
      });
    }
  }

  if (existing && existing.state && existing.state.inFinisher) {
    const partnerUid = existing.state.finisherPartner;
    unlockFinisherPair(worldId, uid, partnerUid);
    broadcastRoom(worldId, { type: "finisher_cancel", uid, partnerUid });
  }

  room.delete(uid);
  broadcastRoom(worldId, { type: "player_leave", uid });
  if (room.size === 0) {
    rooms.delete(worldId);
  }
}

function addCheatStrike(client, reason) {
  if (!client || !client.meta) return;
  client.meta.strikes = (client.meta.strikes || 0) + 1;
  if (client.meta.strikes >= LIMITS.MAX_STRIKES_BEFORE_KICK) {
    console.warn(`[AntiCheat] Kicking ${client.state.uid} (${reason})`);
    try {
      client.ws.close(4008, "Security violation");
    } catch (err) {}
  }
}

// Heartbeat + Stale Drop State Garbage Collector
const heartbeatInterval = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of recentDropStates.entries()) {
    if (now - v.savedAt > LIMITS.REJOIN_LOCK_WINDOW_MS) {
      recentDropStates.delete(k);
    }
  }
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      try {
        ws.terminate();
      } catch (err) {}
      return;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (err) {}
  });
}, 25000);

wss.on("close", () => clearInterval(heartbeatInterval));

wss.on("connection", (ws, req) => {
  const clientIp = getClientIp(req);
  const currentIpCount = ipConnCounts.get(clientIp) || 0;

  if (currentIpCount >= LIMITS.MAX_CONNS_PER_IP) {
    try {
      ws.close(4029, "Too many connections");
    } catch (err) {}
    return;
  }
  ipConnCounts.set(clientIp, currentIpCount + 1);

  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  let myWorldId = null;
  let myUid = null;
  let didCleanLeave = false;

  let msgWindowStart = Date.now();
  let msgCountInWindow = 0;
  let rateViolations = 0;

  function checkRateLimit() {
    const now = Date.now();
    if (now - msgWindowStart >= 1000) {
      msgWindowStart = now;
      msgCountInWindow = 0;
    }
    msgCountInWindow++;
    if (msgCountInWindow > LIMITS.MAX_MSGS_PER_SEC) {
      rateViolations++;
      if (rateViolations >= 5) {
        try {
          ws.close(4008, "Packet flood detected");
        } catch (err) {}
      }
      return false;
    }
    return true;
  }

  ws.on("message", (raw) => {
    if (!checkRateLimit()) return;
    if (raw && raw.length > LIMITS.MAX_PAYLOAD_BYTES) return;

    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (err) {
      return;
    }
    if (!data || typeof data !== "object" || typeof data.type !== "string") return;

    const now = Date.now();

    if (data.type === "ping") {
      safeSend(ws, { type: "pong", t: Number(data.t) || 0, st: now });
      return;
    }

    if (data.type === "leave") {
      didCleanLeave = true;
      if (myWorldId && myUid) {
        removePlayerFromRoom(myWorldId, myUid, ws, true);
        myWorldId = null;
        myUid = null;
      }
      return;
    }

    if (data.type === "join") {
      const nextWorldId = cleanId(data.worldId, 64);
      const nextUid = cleanId(data.uid, 64);
      if (!nextWorldId || !nextUid) return;

      const room = getRoom(nextWorldId);
      if (room.size >= LIMITS.MAX_ROOM_PLAYERS && !room.has(nextUid)) {
        safeSend(ws, { type: "error", message: "Server room is full." });
        return;
      }

      if (myWorldId && (myWorldId !== nextWorldId || myUid !== nextUid)) {
        removePlayerFromRoom(myWorldId, myUid, ws, true);
      }

      const prevClient = room.get(nextUid);
      let carryPos = null;
      if (prevClient && prevClient.ws && prevClient.ws !== ws) {
        carryPos = {
          x: prevClient.state.x,
          y: prevClient.state.y,
          z: prevClient.state.z,
          rotY: prevClient.state.rotY,
          hp: prevClient.state.hp,
          maxHp: prevClient.state.maxHp
        };
        try {
          prevClient.ws.close(4009, "Session replaced");
        } catch (err) {}
      }

      myWorldId = nextWorldId;
      myUid = nextUid;
      didCleanLeave = false;

      // Authoritative Anti-Lag-Switch Check: If rejoining after a drop, restore exact last server position!
      const dropKey = `${myWorldId}:${myUid}`;
      const savedDrop = recentDropStates.get(dropKey);
      let restoredPos = null;
      if (data.rejoin) {
        if (carryPos) {
          restoredPos = carryPos;
        } else if (savedDrop && now - savedDrop.savedAt <= LIMITS.REJOIN_LOCK_WINDOW_MS) {
          restoredPos = savedDrop;
        }
      }
      recentDropStates.delete(dropKey);

      const startX = restoredPos
        ? restoredPos.x
        : clampFinite(data.x, -LIMITS.WORLD_BOUND, LIMITS.WORLD_BOUND, 0);
      const startY = restoredPos
        ? restoredPos.y
        : clampFinite(data.y, -50, LIMITS.WORLD_BOUND, 2);
      const startZ = restoredPos
        ? restoredPos.z
        : clampFinite(data.z, -LIMITS.WORLD_BOUND, LIMITS.WORLD_BOUND, 0);
      const startRotY = restoredPos
        ? restoredPos.rotY
        : clampFinite(data.rotY, -100, 100, 0);

      const initialState = {
        uid: myUid,
        name: cleanText(data.name || "Player", 24) || "Player",
        x: startX,
        y: startY,
        z: startZ,
        vx: 0,
        vy: 0,
        vz: 0,
        rotY: startRotY,
        moving: false,
        grounded: true,
        blocking: false,
        alive: true,
        hp: restoredPos ? clampFinite(restoredPos.hp, 1, 200, 100) : 100,
        maxHp: restoredPos ? clampFinite(restoredPos.maxHp, 50, 200, 100) : 100,
        inFinisher: false,
        finisherPartner: null,
        anim: "idle",
        avatar: sanitizeAvatar(data.avatar)
      };

      const meta = {
        joinedAt: now,
        lastMoveAt: now,
        lastHitSentAt: 0,
        lastDamagedAt: 0,
        lastHealAt: 0,
        lastDeathAt: 0,
        lastRespawnAt: now,
        lastFinisherAt: 0,
        lastChatAt: 0,
        lastAnimAt: 0,
        eventWindowStart: now,
        eventCount: 0,
        strikes: 0
      };

      room.set(myUid, { ws, state: initialState, meta, finisherTimer: null });

      const players = {};
      for (const [uid, client] of room.entries()) {
        players[uid] = client.state;
      }

      safeSend(ws, {
        type: "snapshot",
        players,
        restoredPos: restoredPos
          ? { x: startX, y: startY, z: startZ, rotY: startRotY, hp: initialState.hp }
          : null
      });
      broadcastRoom(myWorldId, { type: "player_join", player: initialState }, myUid);
      return;
    }

    if (!myWorldId || !myUid) return;
    const room = rooms.get(myWorldId);
    const me = room ? room.get(myUid) : null;
    if (!me || me.ws !== ws) return;

    if (data.type === "move") {
      if (me.state.inFinisher || !me.state.alive) return;

      const nx = clampFinite(data.x, -LIMITS.WORLD_BOUND, LIMITS.WORLD_BOUND, me.state.x);
      const ny = clampFinite(data.y, -60, LIMITS.WORLD_BOUND, me.state.y);
      const nz = clampFinite(data.z, -LIMITS.WORLD_BOUND, LIMITS.WORLD_BOUND, me.state.z);
      const nrot = clampFinite(data.rotY, -100, 100, me.state.rotY);
      const nvx = clampFinite(data.vx, -LIMITS.MAX_VEL_COMPONENT, LIMITS.MAX_VEL_COMPONENT, 0);
      const nvy = clampFinite(data.vy, -LIMITS.MAX_VEL_COMPONENT, LIMITS.MAX_VEL_COMPONENT, 0);
      const nvz = clampFinite(data.vz, -LIMITS.MAX_VEL_COMPONENT, LIMITS.MAX_VEL_COMPONENT, 0);

      const dtSec = Math.max(0.03, (now - me.meta.lastMoveAt) / 1000);
      const inGrace = now - me.meta.lastRespawnAt < 2000 || now - me.meta.joinedAt < 2000;
      const distXZ = Math.hypot(nx - me.state.x, nz - me.state.z);
      const maxAllowedDist = LIMITS.MAX_BURST_SPEED * dtSec + 8.5;

      if (!inGrace && distXZ > maxAllowedDist) {
        addCheatStrike(me, `teleport_speed (${distXZ.toFixed(1)} studs)`);
        return;
      }

      me.meta.lastMoveAt = now;
      me.state.x = nx;
      me.state.y = ny;
      me.state.z = nz;
      me.state.vx = nvx;
      me.state.vy = nvy;
      me.state.vz = nvz;
      me.state.rotY = nrot;
      me.state.moving = Boolean(data.moving);
      if (typeof data.grounded === "boolean") me.state.grounded = data.grounded;
      if (typeof data.blocking === "boolean") me.state.blocking = data.blocking;
      if (typeof data.anim === "string") me.state.anim = cleanText(data.anim, 24);

      broadcastRoom(
        myWorldId,
        {
          type: "player_move",
          uid: myUid,
          x: me.state.x,
          y: me.state.y,
          z: me.state.z,
          vx: me.state.vx,
          vy: me.state.vy,
          vz: me.state.vz,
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

    if (data.type === "hp_sync") {
      if (!me.state.alive || me.state.inFinisher) return;

      const reqMax = clampFinite(data.maxHp, 50, 200, me.state.maxHp || 100);
      me.state.maxHp = Math.round(reqMax);

      const reqHp = clampFinite(data.hp, 0, me.state.maxHp, me.state.hp);
      if (reqHp < me.state.hp) {
        me.state.hp = reqHp;
        me.meta.lastDamagedAt = now;
        return;
      }

      const healDelta = reqHp - me.state.hp;
      if (healDelta <= 0) return;
      if (now - me.meta.lastDamagedAt < 1200) return;

      if (healDelta <= 6) {
        me.state.hp = Math.min(me.state.maxHp, me.state.hp + healDelta);
      } else if (healDelta <= 45 && now - me.meta.lastHealAt >= 2500) {
        me.state.hp = Math.min(me.state.maxHp, me.state.hp + healDelta);
        me.meta.lastHealAt = now;
      } else {
        addCheatStrike(me, `fake_hp_boost (+${healDelta})`);
      }
      return;
    }

    if (data.type === "chat_bubble") {
      if (now - me.meta.lastChatAt < LIMITS.MIN_CHAT_INTERVAL_MS) return;
      const text = cleanText(data.text, 70);
      if (!text) return;
      me.meta.lastChatAt = now;

      broadcastRoom(
        myWorldId,
        { type: "chat_bubble", uid: myUid, name: me.state.name, text },
        myUid
      );
      return;
    }

    if (data.type === "pvp_hit") {
      const targetUid = cleanId(data.targetUid, 64);
      const target = room.get(targetUid);
      if (!target || targetUid === myUid) return;
      if (!me.state.alive || !target.state.alive) return;
      if (me.state.inFinisher || target.state.inFinisher) return;

      if (now - me.meta.lastHitSentAt < LIMITS.MIN_HIT_INTERVAL_MS) {
        addCheatStrike(me, "hit_spam");
        return;
      }

      const dist3D = Math.hypot(
        target.state.x - me.state.x,
        target.state.y - me.state.y,
        target.state.z - me.state.z
      );
      if (dist3D > LIMITS.MAX_HIT_RANGE) {
        addCheatStrike(me, `reach_hack (${dist3D.toFixed(1)} studs)`);
        return;
      }

      me.meta.lastHitSentAt = now;

      const rawDamage = clampFinite(data.damage, 1, LIMITS.MAX_SINGLE_DAMAGE, 10);
      const blocked = Boolean(target.state.blocking);
      const finalDamage = blocked ? Math.max(1, Math.round(rawDamage * 0.3)) : Math.round(rawDamage);
      const kbScale = blocked ? 0.35 : 1.0;

      const currentHp = typeof target.state.hp === "number" ? target.state.hp : 100;
      const maxHp = typeof target.state.maxHp === "number" ? target.state.maxHp : 100;
      const nextHp = Math.max(0, currentHp - finalDamage);
      target.meta.lastDamagedAt = now;

      const finCfg = data.finisher && typeof data.finisher === "object" ? data.finisher : null;
      const canFinish = finCfg && !blocked && now - me.meta.lastFinisherAt >= LIMITS.FINISHER_COOLDOWN_MS;
      const thresholdPct = canFinish
        ? clampFinite(finCfg.thresholdPct, 1, LIMITS.MAX_FINISHER_THRESHOLD_PCT, 25)
        : 0;
      const isLowHp = canFinish && (nextHp <= 0 || (currentHp / Math.max(1, maxHp)) * 100 <= thresholdPct);

      if (isLowHp) {
        me.meta.lastFinisherAt = now;
        const durationMs = Math.round(clampFinite(finCfg.durationMs, 1500, 8500, 5000));
        me.state.inFinisher = true;
        me.state.finisherPartner = targetUid;
        target.state.inFinisher = true;
        target.state.finisherPartner = myUid;
        target.state.hp = Math.max(1, Math.min(currentHp, Math.round(maxHp * 0.05)));

        const cleanFinisher = {
          name: cleanText(finCfg.name || "FINISHER", 36) || "FINISHER",
          clipId: cleanId(finCfg.clipId, 48),
          style: cleanText(finCfg.style || "custom", 24),
          color: cleanText(finCfg.color || "#38bdf8", 16),
          coreColor: cleanText(finCfg.coreColor || "#ffffff", 16),
          subtitle: cleanText(finCfg.subtitle || "", 110),
          voiceUrl: /^https?:\/\//i.test(String(finCfg.voiceUrl || ""))
            ? String(finCfg.voiceUrl).slice(0, 320)
            : "",
          durationMs
        };

        broadcastRoom(
          myWorldId,
          {
            type: "finisher_start",
            attackerUid: myUid,
            attackerName: me.state.name,
            targetUid,
            targetName: target.state.name,
            x: target.state.x,
            y: target.state.y,
            z: target.state.z,
            facingYaw: clampFinite(me.state.rotY, -100, 100, 0),
            finisher: cleanFinisher
          },
          null
        );

        const wId = myWorldId;
        const aUid = myUid;
        const tUid = targetUid;
        me.finisherTimer = setTimeout(() => {
          const r = rooms.get(wId);
          const t = r ? r.get(tUid) : null;
          if (t && t.state.inFinisher) {
            unlockFinisherPair(wId, aUid, tUid);
            t.state.hp = 0;
            t.state.alive = false;
            t.meta.lastDeathAt = Date.now();
            broadcastRoom(wId, {
              type: "finisher_end",
              attackerUid: aUid,
              targetUid: tUid,
              weapon: cleanFinisher.name
            });
          }
        }, durationMs + 700);
        return;
      }

      target.state.hp = nextHp;
      if (nextHp <= 0) {
        target.state.alive = false;
        target.meta.lastDeathAt = now;
      }

      broadcastRoom(
        myWorldId,
        {
          type: "player_hit",
          fromUid: myUid,
          fromName: me.state.name,
          targetUid,
          damage: finalDamage,
          targetHp: nextHp,
          targetMaxHp: maxHp,
          blocked,
          kbX: clampFinite(data.kbX, -LIMITS.MAX_KNOCKBACK_XZ, LIMITS.MAX_KNOCKBACK_XZ, 0) * kbScale,
          kbY: clampFinite(data.kbY, 0, LIMITS.MAX_KNOCKBACK_Y, 0.22) * kbScale,
          kbZ: clampFinite(data.kbZ, -LIMITS.MAX_KNOCKBACK_XZ, LIMITS.MAX_KNOCKBACK_XZ, 0) * kbScale,
          stunMs: blocked ? 180 : Math.round(clampFinite(data.stunMs, 0, 1200, 320)),
          weapon: cleanText(data.weapon || "Attack", 28)
        },
        null
      );
      return;
    }

    if (data.type === "finisher_end") {
      if (!me.state.inFinisher) return;
      const targetUid = me.state.finisherPartner;
      const target = targetUid ? room.get(targetUid) : null;
      if (!target || target.state.finisherPartner !== myUid) return;

      unlockFinisherPair(myWorldId, myUid, targetUid);
      target.state.hp = 0;
      target.state.alive = false;
      target.meta.lastDeathAt = now;

      broadcastRoom(myWorldId, {
        type: "finisher_end",
        attackerUid: myUid,
        targetUid,
        weapon: cleanText(data.weapon || "Finisher", 36)
      });
      return;
    }

    if (data.type === "player_anim") {
      if (now - me.meta.lastAnimAt < 120) return;
      me.meta.lastAnimAt = now;

      broadcastRoom(
        myWorldId,
        {
          type: "player_anim",
          uid: myUid,
          anim: cleanText(data.anim || "katana_slash", 28),
          clipId: cleanId(data.clipId, 48),
          fxColor: cleanText(data.fxColor || "#00d2ff", 16),
          x: me.state.x,
          y: me.state.y,
          z: me.state.z,
          rotY: me.state.rotY
        },
        myUid
      );
      return;
    }

    if (data.type === "player_death") {
      if (!me.state.alive || me.state.inFinisher) return;
      me.state.alive = false;
      me.state.hp = 0;
      me.meta.lastDeathAt = now;

      broadcastRoom(
        myWorldId,
        { type: "player_death", uid: myUid, x: me.state.x, y: me.state.y, z: me.state.z },
        myUid
      );
      return;
    }

    if (data.type === "player_respawn") {
      if (me.state.alive && now - me.meta.lastDeathAt < 1000) return;
      me.state.alive = true;
      me.state.hp = me.state.maxHp || 100;
      me.state.inFinisher = false;
      me.state.finisherPartner = null;
      me.state.x = clampFinite(data.x, -LIMITS.WORLD_BOUND, LIMITS.WORLD_BOUND, 0);
      me.state.y = clampFinite(data.y, -20, LIMITS.WORLD_BOUND, 2);
      me.state.z = clampFinite(data.z, -LIMITS.WORLD_BOUND, LIMITS.WORLD_BOUND, 0);
      me.state.vx = 0;
      me.state.vy = 0;
      me.state.vz = 0;
      me.meta.lastRespawnAt = now;
      me.meta.lastMoveAt = now;

      broadcastRoom(
        myWorldId,
        { type: "player_respawn", uid: myUid, x: me.state.x, y: me.state.y, z: me.state.z },
        myUid
      );
      return;
    }

    if (data.type === "game_event") {
      if (now - me.meta.eventWindowStart >= 5000) {
        me.meta.eventWindowStart = now;
        me.meta.eventCount = 0;
      }
      me.meta.eventCount++;
      if (me.meta.eventCount > 10) {
        addCheatStrike(me, "event_spam");
        return;
      }

      const eventName = cleanId(data.event, 48);
      if (!eventName) return;

      let cleanPayload = null;
      if (data.payload !== undefined) {
        try {
          const serialized = JSON.stringify(data.payload);
          if (serialized.length > LIMITS.MAX_EVENT_BYTES) return;
          cleanPayload = JSON.parse(serialized);
        } catch (err) {
          return;
        }
      }

      broadcastRoom(
        myWorldId,
        {
          type: "game_event",
          fromUid: myUid,
          fromName: me.state.name,
          event: eventName,
          payload: cleanPayload
        },
        data.includeSelf ? null : myUid
      );
    }
  });

  ws.on("close", () => {
    const cnt = (ipConnCounts.get(clientIp) || 1) - 1;
    if (cnt <= 0) ipConnCounts.delete(clientIp);
    else ipConnCounts.set(clientIp, cnt);
    removePlayerFromRoom(myWorldId, myUid, ws, didCleanLeave);
  });

  ws.on("error", () => {});
});

server.listen(PORT, () => {
  console.log(`SteroMax Multiplayer Server V4.2 (Pro Netcode + Anti-Lag-Switch) running on port ${PORT}`);
});
