const WebSocket = require('ws');
const https = require('https');
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Debug logging to file
function debugLog(...args) {
    const msg = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
    fs.appendFileSync('/tmp/server-debug.log', msg);
    console.log(...args);
}

// Global error handlers
process.on('uncaughtException', (err) => {
    debugLog(`[FATAL] Uncaught exception: ${err.message}`);
    debugLog(`[FATAL] Stack: ${err.stack}`);
});

process.on('unhandledRejection', (reason, promise) => {
    debugLog(`[FATAL] Unhandled rejection: ${reason}`);
});

// ============================================================
// Session Store — IP + token identity, persisted to disk
// ============================================================
const SESSIONS_FILE = path.join(__dirname, 'sessions.json');
const SESSION_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const sessions = new Map(); // token -> sessionData

function loadSessions() {
    try {
        if (fs.existsSync(SESSIONS_FILE)) {
            const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
            const now = Date.now();
            for (const s of raw) {
                if (now - s.lastSeen > SESSION_EXPIRY_MS) continue;
                sessions.set(s.token, s);
            }
            debugLog(`[SESSION] Loaded ${sessions.size} sessions (pruned expired)`);
        }
    } catch (e) {
        debugLog(`[SESSION] Failed to load sessions: ${e.message}`);
    }
}

function saveSessions() {
    try {
        const arr = Array.from(sessions.values());
        fs.writeFileSync(SESSIONS_FILE, JSON.stringify(arr, null, 2));
    } catch (e) {
        debugLog(`[SESSION] Failed to save sessions: ${e.message}`);
    }
}

let saveTimeout = null;
function scheduleSave() {
    if (saveTimeout) return;
    saveTimeout = setTimeout(() => {
        saveTimeout = null;
        saveSessions();
    }, 5000);
}

function createSession(ip, name, teamId) {
    const token = crypto.randomBytes(32).toString('hex');
    const session = {
        token,
        ip,
        name,
        teamId,
        totalKills: 0,
        totalBounty: 0,
        createdAt: Date.now(),
        lastSeen: Date.now()
    };
    sessions.set(token, session);
    scheduleSave();
    return session;
}

function findSessionByToken(token, ip) {
    if (!token) return null;
    const s = sessions.get(token);
    if (!s) return null;
    if (s.ip !== ip) {
        debugLog(`[SESSION] Token/IP mismatch: stored=${s.ip}, connect=${ip}`);
        return null;
    }
    if (Date.now() - s.lastSeen > SESSION_EXPIRY_MS) {
        sessions.delete(token);
        scheduleSave();
        return null;
    }
    return s;
}

function findSessionByIP(ip) {
    let best = null;
    for (const s of sessions.values()) {
        if (s.ip === ip && (!best || s.lastSeen > best.lastSeen)) {
            best = s;
        }
    }
    return best;
}

function isNameTaken(name, excludeToken) {
    const lower = name.toLowerCase();
    for (const [id, player] of players) {
        if (player.name && player.name.toLowerCase() === lower) {
            if (player.sessionToken === excludeToken) continue;
            return true;
        }
    }
    return false;
}

loadSessions();

// Flush sessions on shutdown
process.on('SIGTERM', () => { saveSessions(); process.exit(0); });
process.on('SIGINT', () => { saveSessions(); process.exit(0); });

const app = express();

// SSL certificates
const serverOptions = {
    key: fs.readFileSync('key.pem'),
    cert: fs.readFileSync('cert.pem')
};

const server = https.createServer(serverOptions, app);

// Serve static files
app.use(express.static(__dirname));

const wss = new WebSocket.Server({ server });
const players = new Map();
const walls = []; // Track all active walls
const aiBots = new Map(); // AI bots managed by server
let nextAIId = 1;

// AI Bot names pool
const AI_NAMES = [
    'EZMODE', '2EZ', 'EZPWN', 'GG2EZ', 'NOOB_HUNTER', 'PWN_STAR',
    'REKT_U', 'GET_GUD', 'BOT_SWAG', 'TERMINATOR', 'DEATH_DEALER',
    'CHAOS_BOT', 'PAIN_TRAIN', 'SKULL_CRUSHER', 'DOOM_BRINGER'
];

// Server-side Ship physics
class ServerShip {
    constructor(x, y) {
        this.pos = { x, y };
        this.vel = { x: 0, y: 0 };
        this.angle = Math.random() * Math.PI * 2;
        this.energy = DEFAULT_MAX_ENERGY;
        this.maxEnergy = DEFAULT_MAX_ENERGY;
        this.alive = true;
        this.rotationSpeed = 4.5;
        this.thrustPower = 350;
        this.maxSpeed = 400;
        this.friction = 0.98;
    }

    update(input, deltaTime) {
        // Rotation
        if (input.left) this.angle -= this.rotationSpeed * deltaTime;
        if (input.right) this.angle += this.rotationSpeed * deltaTime;

        // Thrust
        if (input.thrust) {
            const thrustX = Math.cos(this.angle) * this.thrustPower * deltaTime;
            const thrustY = Math.sin(this.angle) * this.thrustPower * deltaTime;
            this.vel.x += thrustX;
            this.vel.y += thrustY;
        }

        // Friction
        this.vel.x *= this.friction;
        this.vel.y *= this.friction;

        // Speed cap
        const speed = Math.sqrt(this.vel.x * this.vel.x + this.vel.y * this.vel.y);
        if (speed > this.maxSpeed) {
            this.vel.x = (this.vel.x / speed) * this.maxSpeed;
            this.vel.y = (this.vel.y / speed) * this.maxSpeed;
        }

        // Position update
        this.pos.x += this.vel.x * deltaTime;
        this.pos.y += this.vel.y * deltaTime;

        // Clamp to world bounds
        const clamped = clampShipPosition(this.pos.x, this.pos.y);
        this.pos.x = clamped.x;
        this.pos.y = clamped.y;

        // Energy regen
        if (this.energy < this.maxEnergy) {
            this.energy = Math.min(this.maxEnergy, this.energy + 50 * deltaTime);
        }
    }
}

// Server-side AI Controller (simplified)
class ServerAIController {
    constructor(ship, botId) {
        this.ship = ship;
        this.botId = botId;
        this.targetPosition = null;
        this.lastTargetUpdate = 0;
        this.currentTarget = null;
        this.lastFireTime = 0;
        this.state = 'WANDERING';
    }

    update(deltaTime, gameState) {
        const input = { left: false, right: false, thrust: false, fire: false };

        // Check if in safe zone - leave it
        if (isInSafeZone(this.ship.pos.x, this.ship.pos.y)) {
            return this.navigateOutOfSafeZone(input);
        }

        // Find nearest enemy
        const enemy = this.findNearestEnemy(gameState);

        if (enemy) {
            // Attack mode
            const leadPos = this.getLeadPosition(enemy);
            const steering = this.getSteeringToward(leadPos.x, leadPos.y);

            input.left = steering.turnLeft;
            input.right = steering.turnRight;
            input.thrust = steering.distance > 100;

            // Fire when aligned
            if (Math.abs(steering.angleDiff) < 0.2 &&
                steering.distance < 500 &&
                this.ship.energy > 300 &&
                Date.now() - this.lastFireTime > 150) {
                input.fire = true;
                this.lastFireTime = Date.now();
            }
        } else {
            // Wander mode
            this.ensureWanderTarget();
            if (this.targetPosition) {
                const steering = this.getSteeringToward(this.targetPosition.x, this.targetPosition.y);
                input.left = steering.turnLeft;
                input.right = steering.turnRight;
                input.thrust = steering.shouldThrust;
            } else {
                // Fallback: just thrust forward
                input.thrust = true;
            }
        }

        // Debug occasionally
        if (Math.random() < 0.01) {
            const enemyInfo = enemy ? `enemy@${enemy.pos.x.toFixed(0)},${enemy.pos.y.toFixed(0)}` : 'no enemy';
            debugLog(`[AI INPUT] thrust:${input.thrust} left:${input.left} right:${input.right} pos:${this.ship.pos.x.toFixed(0)},${this.ship.pos.y.toFixed(0)} ${enemyInfo}`);
        }

        return input;
    }

    findNearestEnemy(gameState) {
        let nearest = null;
        let nearestDistSq = 800 * 800; // Perception radius

        // Check players (skip AI bots - they're handled separately)
        for (const [id, player] of gameState.players) {
            if (player.isAI) continue; // Skip AI entries in players map
            if (isInSafeZone(player.x, player.y)) continue;

            const dx = player.x - this.ship.pos.x;
            const dy = player.y - this.ship.pos.y;
            const distSq = dx * dx + dy * dy;

            if (distSq < nearestDistSq) {
                nearestDistSq = distSq;
                nearest = { pos: { x: player.x, y: player.y }, vel: { x: 0, y: 0 }, id };
                if (Math.random() < 0.005) {
                    debugLog(`[AI ENEMY] Bot ${this.botId} found player ${id} at ${player.x.toFixed(0)},${player.y.toFixed(0)} dist=${Math.sqrt(distSq).toFixed(0)}`);
                }
            }
        }

        // Check other AI bots
        for (const [id, bot] of gameState.aiBots) {
            if (id === this.botId) continue;
            if (!bot.ship.alive) continue;
            if (isInSafeZone(bot.ship.pos.x, bot.ship.pos.y)) continue;

            const dx = bot.ship.pos.x - this.ship.pos.x;
            const dy = bot.ship.pos.y - this.ship.pos.y;
            const distSq = dx * dx + dy * dy;

            if (distSq < nearestDistSq) {
                nearestDistSq = distSq;
                nearest = { pos: bot.ship.pos, vel: bot.ship.vel, id };
                if (Math.random() < 0.005) {
                    debugLog(`[AI ENEMY] Bot ${this.botId} found other bot ${id} at ${bot.ship.pos.x.toFixed(0)},${bot.ship.pos.y.toFixed(0)} dist=${Math.sqrt(distSq).toFixed(0)}`);
                }
            }
        }

        return nearest;
    }

    getLeadPosition(target) {
        const dx = target.pos.x - this.ship.pos.x;
        const dy = target.pos.y - this.ship.pos.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const bulletSpeed = 800;
        const timeToHit = dist / bulletSpeed;

        return {
            x: target.pos.x + (target.vel.x || 0) * timeToHit,
            y: target.pos.y + (target.vel.y || 0) * timeToHit
        };
    }

    getSteeringToward(targetX, targetY) {
        const dx = targetX - this.ship.pos.x;
        const dy = targetY - this.ship.pos.y;
        const targetAngle = Math.atan2(dy, dx);
        const distance = Math.sqrt(dx * dx + dy * dy);

        let angleDiff = targetAngle - this.ship.angle;
        while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
        while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;

        return {
            turnLeft: angleDiff < -0.05,
            turnRight: angleDiff > 0.05,
            shouldThrust: Math.abs(angleDiff) < Math.PI / 3,
            angleDiff,
            distance
        };
    }

    navigateOutOfSafeZone(input) {
        const dx = this.ship.pos.x - SAFE_ZONE.x;
        const dy = this.ship.pos.y - SAFE_ZONE.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const targetX = SAFE_ZONE.x + (dx / dist) * (SAFE_ZONE.radius + 100);
        const targetY = SAFE_ZONE.y + (dy / dist) * (SAFE_ZONE.radius + 100);

        const steering = this.getSteeringToward(targetX, targetY);
        input.left = steering.turnLeft;
        input.right = steering.turnRight;
        input.thrust = true;
        return input;
    }

    ensureWanderTarget() {
        const now = Date.now();
        if (!this.targetPosition || now - this.lastTargetUpdate > 5000) {
            const margin = 400;
            const newTarget = {
                x: margin + Math.random() * (WORLD_WIDTH - margin * 2),
                y: PLAYFIELD_TOP + margin + Math.random() * (PLAYFIELD_BOTTOM - PLAYFIELD_TOP - margin * 2)
            };
            debugLog(`[AI WANDER] Setting target to ${newTarget.x.toFixed(0)},${newTarget.y.toFixed(0)}`);
            this.targetPosition = newTarget;
            this.lastTargetUpdate = now;
        }
    }
}

// Spawn an AI bot
function spawnAIBot() {
    const id = `ai-${nextAIId++}`;
    const margin = 300;
    let x, y, attempts = 0;

    // Find spawn position outside safe zone
    do {
        x = margin + Math.random() * (WORLD_WIDTH - margin * 2);
        y = PLAYFIELD_TOP + margin + Math.random() * (PLAYFIELD_BOTTOM - PLAYFIELD_TOP - margin * 2);
        attempts++;
    } while (isInSafeZone(x, y) && attempts < 20);

    const ship = new ServerShip(x, y);
    const controller = new ServerAIController(ship, id);
    const name = AI_NAMES[Math.floor(Math.random() * AI_NAMES.length)];

    const bot = {
        id,
        name,
        ship,
        controller,
        bounty: 50,
        teamId: null,
        isAI: true
    };

    aiBots.set(id, bot);

    // Add to players map for team tracking
    players.set(id, {
        ws: null, // No WebSocket for AI
        id,
        name,
        x: ship.pos.x,
        y: ship.pos.y,
        bounty: bot.bounty,
        shipType: 1,
        energy: ship.energy,
        maxEnergy: ship.maxEnergy,
        warpBeacon: null,
        teamId: null,
        isAI: true
    });

    // Assign to team
    const team = assignPlayerToTeam(id);
    if (team) {
        bot.teamId = team.id;
    }

    console.log(`AI Bot ${name} (${id}) spawned at (${Math.round(x)}, ${Math.round(y)}), team: ${team ? team.name : 'none'}`);

    // Broadcast to all players
    broadcastAIJoined(bot);
    broadcastTeamsUpdate();

    return bot;
}

function broadcastAIJoined(bot) {
    const joinData = {
        type: 'aiJoined',
        bot: {
            id: bot.id,
            name: bot.name,
            x: bot.ship.pos.x,
            y: bot.ship.pos.y,
            angle: bot.ship.angle,
            bounty: bot.bounty,
            teamId: bot.teamId
        }
    };
    const msg = JSON.stringify(joinData);
    players.forEach((player) => {
        if (player.ws && player.ws.readyState === WebSocket.OPEN) {
            player.ws.send(msg);
        }
    });
}

// AI game loop
let lastAIUpdate = Date.now();
const AI_UPDATE_INTERVAL = 50; // 20 updates per second

setInterval(() => {
    try {
        const now = Date.now();
        const deltaTime = (now - lastAIUpdate) / 1000;
        lastAIUpdate = now;

        if (aiBots.size === 0) return;

        // Debug: log occasionally
        if (Math.random() < 0.02) {
            debugLog(`[AI LOOP] Running with ${aiBots.size} bots`);
        }

        const gameState = { players, aiBots };
        const updates = [];

        for (const [id, bot] of aiBots) {
            if (!bot.ship || !bot.ship.alive) continue;

            // Get AI input
            const input = bot.controller.update(deltaTime, gameState);

            // Update ship physics
            bot.ship.update(input, deltaTime);

            // Sync to players map
            const playerEntry = players.get(id);
            if (playerEntry) {
                playerEntry.x = bot.ship.pos.x;
                playerEntry.y = bot.ship.pos.y;
                playerEntry.energy = bot.ship.energy;
            }

            // Collect update data
            updates.push({
                id: bot.id,
                x: bot.ship.pos.x,
                y: bot.ship.pos.y,
                angle: bot.ship.angle,
                vx: bot.ship.vel.x,
                vy: bot.ship.vel.y,
                energy: bot.ship.energy
            });

            // Handle firing
            if (input.fire && bot.ship.energy > 100) {
                bot.ship.energy -= 50;
                broadcastAIBullet(bot);
            }
        }
        // Broadcast all AI updates
        if (updates.length > 0) {
            const updateMsg = JSON.stringify({ type: 'aiUpdates', bots: updates });
            let sentCount = 0;
            players.forEach((player) => {
                if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                    player.ws.send(updateMsg);
                    sentCount++;
                }
            });
            // Debug occasionally
            if (Math.random() < 0.01) {
                debugLog(`[AI BROADCAST] Sent ${updates.length} bot updates to ${sentCount} players, first bot pos: ${updates[0].x.toFixed(0)},${updates[0].y.toFixed(0)}`);
            }
        }
    } catch (err) {
        debugLog(`[AI ERROR] Game loop error: ${err.message}`);
        console.error(err.stack);
    }
}, AI_UPDATE_INTERVAL);

function broadcastAIBullet(bot) {
    const bulletSpeed = 800;
    const bulletData = {
        type: 'aiBullet',
        botId: bot.id,
        x: bot.ship.pos.x + Math.cos(bot.ship.angle) * 20,
        y: bot.ship.pos.y + Math.sin(bot.ship.angle) * 20,
        vx: Math.cos(bot.ship.angle) * bulletSpeed + bot.ship.vel.x * 0.3,
        vy: Math.sin(bot.ship.angle) * bulletSpeed + bot.ship.vel.y * 0.3,
        weaponLevel: 0
    };
    const msg = JSON.stringify(bulletData);
    players.forEach((player) => {
        if (player.ws && player.ws.readyState === WebSocket.OPEN) {
            player.ws.send(msg);
        }
    });
}

// Team management
const teams = new Map(); // teamId -> { id, name, color, members: Set of playerIds }
const TEAM_COLORS = ['#00aaff', '#ff4444', '#44ff44', '#ffaa00', '#ff44ff', '#44ffff', '#ffff44', '#aa44ff'];
const DEFAULT_TEAM_NAMES = ['Blue Team', 'Red Team'];
const MAX_TEAM_SIZE = 4;
const AUTO_REBALANCE_INTERVAL = 15 * 60 * 1000; // 15 minutes
let autoRebalanceEnabled = true;
let nextTeamId = 1;

function createTeam(name = null) {
    const id = nextTeamId++;
    const colorIndex = (id - 1) % TEAM_COLORS.length;
    const team = {
        id,
        name: name || `Team ${id}`,
        color: TEAM_COLORS[colorIndex],
        members: new Set()
    };
    teams.set(id, team);
    console.log(`Created team: ${team.name} (${team.color})`);
    return team;
}

// Pre-create the default two teams on startup
for (const name of DEFAULT_TEAM_NAMES) {
    createTeam(name);
}

function getSmallestTeam() {
    if (teams.size === 0) return null;
    let smallest = null;
    let smallestSize = Infinity;
    for (const team of teams.values()) {
        // Skip full teams
        if (team.members.size >= MAX_TEAM_SIZE) continue;
        if (team.members.size < smallestSize) {
            smallestSize = team.members.size;
            smallest = team;
        }
    }
    return smallest;
}

function allTeamsFull() {
    for (const team of teams.values()) {
        if (team.members.size < MAX_TEAM_SIZE) return false;
    }
    return true;
}

function assignPlayerToTeam(playerId, teamId = null) {
    const player = players.get(playerId);
    if (!player) return null;

    // Remove from current team if any
    if (player.teamId) {
        const oldTeam = teams.get(player.teamId);
        if (oldTeam) {
            oldTeam.members.delete(playerId);
        }
    }

    let team;
    if (teamId && teams.has(teamId)) {
        const requested = teams.get(teamId);
        // Only allow if team has room
        if (requested.members.size < MAX_TEAM_SIZE) {
            team = requested;
        } else {
            // Requested team full, auto-assign instead
            team = getSmallestTeam();
        }
    } else {
        // Auto-assign to smallest team with room
        team = getSmallestTeam();
    }

    // All teams full — create a new one
    if (!team) {
        team = createTeam();
    }

    team.members.add(playerId);
    player.teamId = team.id;
    return team;
}

function getTeamsState() {
    const teamsData = [];
    for (const team of teams.values()) {
        const memberList = [];
        for (const memberId of team.members) {
            const player = players.get(memberId);
            if (player) {
                memberList.push({
                    id: memberId,
                    name: player.name || `Pilot ${memberId.substring(0, 4)}`,
                    bounty: player.bounty || 0,
                    isAI: player.isAI || false
                });
            }
        }
        teamsData.push({
            id: team.id,
            name: team.name,
            color: team.color,
            members: memberList,
            score: memberList.reduce((sum, m) => sum + m.bounty, 0)
        });
    }
    console.log(`[TEAM DEBUG] getTeamsState returning ${teamsData.length} teams`);
    return teamsData;
}

function rebalanceTeams() {
    if (!autoRebalanceEnabled || teams.size < 2) return;

    const teamsArray = Array.from(teams.values());
    teamsArray.sort((a, b) => b.members.size - a.members.size);

    const largest = teamsArray[0];
    const smallest = teamsArray[teamsArray.length - 1];
    const diff = largest.members.size - smallest.members.size;

    // Only rebalance if difference is 2 or more
    if (diff >= 2) {
        // Move one AI from largest to smallest (prefer AI over players)
        for (const memberId of largest.members) {
            const player = players.get(memberId);
            if (player && player.isAI) {
                largest.members.delete(memberId);
                smallest.members.add(memberId);
                player.teamId = smallest.id;
                console.log(`Rebalanced: moved ${player.name || memberId} to ${smallest.name}`);
                broadcastTeamsUpdate();
                return;
            }
        }
    }
}

function broadcastTeamsUpdate() {
    const teamsData = {
        type: 'teamsUpdate',
        teams: getTeamsState(),
        autoRebalanceEnabled
    };
    const msg = JSON.stringify(teamsData);
    players.forEach((player) => {
        if (player.ws && player.ws.readyState === WebSocket.OPEN) {
            player.ws.send(msg);
        }
    });
}

// Auto-rebalance timer
setInterval(() => {
    if (autoRebalanceEnabled) {
        rebalanceTeams();
    }
}, AUTO_REBALANCE_INTERVAL);
const SHIP_SELECTION_ENABLED = true;
const DEFAULT_SHIP_TYPE = 1;
const WORLD_WIDTH = 8000;
const WORLD_HEIGHT = 5200;
const DEFAULT_MAX_ENERGY = 1100;
const PLAYFIELD_VERTICAL_MARGIN = 120;
const PLAYFIELD_TOP = PLAYFIELD_VERTICAL_MARGIN;
const PLAYFIELD_BOTTOM = WORLD_HEIGHT - PLAYFIELD_VERTICAL_MARGIN;
const DEFAULT_SHIP_MARGIN = 20;
const WARP_BEACON_LIFETIME_MS = 180000;
const SAFE_ZONE = {
    x: WORLD_WIDTH / 2,
    y: WORLD_HEIGHT / 2,
    radius: 250
};
const ENERGY_TOLERANCE = 1;
const SAFE_ZONE_RADIUS_SQUARED = SAFE_ZONE.radius * SAFE_ZONE.radius;

function isInSafeZone(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return false;
    }
    const dx = x - SAFE_ZONE.x;
    const dy = y - SAFE_ZONE.y;
    return (dx * dx + dy * dy) <= SAFE_ZONE_RADIUS_SQUARED;
}

function clampShipPosition(x, y, margin = DEFAULT_SHIP_MARGIN) {
    const minX = margin;
    const maxX = WORLD_WIDTH - margin;
    const minY = PLAYFIELD_TOP + margin;
    const maxY = PLAYFIELD_BOTTOM - margin;

    const clampedX = Math.max(minX, Math.min(maxX, Number.isFinite(x) ? x : SAFE_ZONE.x));
    const clampedY = Math.max(minY, Math.min(maxY, Number.isFinite(y) ? y : SAFE_ZONE.y));
    return { x: clampedX, y: clampedY };
}

function sanitizeWarpBeacon(beacon) {
    if (!beacon) {
        return null;
    }
    const now = Date.now();
    if (!Number.isFinite(beacon.x) || !Number.isFinite(beacon.y) || !Number.isFinite(beacon.expiresAt)) {
        return null;
    }
    if (typeof beacon.id !== 'string') {
        return null;
    }
    if (now > beacon.expiresAt) {
        return null;
    }
    return {
        id: beacon.id,
        x: beacon.x,
        y: beacon.y,
        createdAt: Number.isFinite(beacon.createdAt) ? beacon.createdAt : now,
        expiresAt: beacon.expiresAt
    };
}

wss.on('connection', function connection(ws, req) {
    const ip = req.headers['x-forwarded-for']
        ? req.headers['x-forwarded-for'].split(',')[0].trim()
        : req.socket.remoteAddress;
    debugLog(`[CONN] New connection from ${ip}`);

    // Parse cookies from upgrade request
    const cookies = {};
    (req.headers.cookie || '').split(';').forEach(c => {
        const [k, ...v] = c.trim().split('=');
        if (k) cookies[k.trim()] = decodeURIComponent(v.join('='));
    });

    const clientToken = cookies['subspace_session'] || null;
    const clientName = cookies['subspace_username'] || null;
    const clientTeamPref = cookies['subspace_team'] || 'auto';

    // Resolve or create session
    let session = findSessionByToken(clientToken, ip);
    let isReconnect = !!session;

    if (!session) {
        session = findSessionByIP(ip);
        if (session) {
            isReconnect = true;
            debugLog(`[SESSION] IP-match reconnect for ${ip}, name=${session.name}`);
        }
    }

    // Determine player name
    let playerName;
    if (isReconnect) {
        playerName = session.name;
    } else {
        playerName = (clientName || 'Pilot').trim().substring(0, 16);
        if (playerName.length < 2) playerName = 'Pilot';
        if (isNameTaken(playerName, null)) {
            const suffix = Math.random().toString(36).substr(2, 3);
            playerName = (playerName.substring(0, 12) + '_' + suffix).substring(0, 16);
        }
    }

    if (!session) {
        session = createSession(ip, playerName, null);
    }

    session.lastSeen = Date.now();
    session.name = playerName;
    scheduleSave();

    const playerId = Math.random().toString(36).substr(2, 9);
    players.set(playerId, {
        ws,
        id: playerId,
        name: playerName,
        sessionToken: session.token,
        ip: ip,
        x: SAFE_ZONE.x,
        y: SAFE_ZONE.y,
        bounty: 0,
        shipType: DEFAULT_SHIP_TYPE,
        energy: DEFAULT_MAX_ENERGY,
        maxEnergy: DEFAULT_MAX_ENERGY,
        warpBeacon: null,
        teamId: null,
        isAI: false
    });

    // Team assignment: reconnect restores saved team, otherwise use preference
    let teamIdToAssign = null;
    if (isReconnect && session.teamId && teams.has(session.teamId)) {
        teamIdToAssign = session.teamId;
    } else if (clientTeamPref !== 'auto') {
        const prefId = parseInt(clientTeamPref);
        if (prefId && teams.has(prefId)) {
            teamIdToAssign = prefId;
        }
    }

    const assignedTeam = assignPlayerToTeam(playerId, teamIdToAssign);
    session.teamId = assignedTeam ? assignedTeam.id : null;
    scheduleSave();

    debugLog(`[SESSION] ${isReconnect ? 'Reconnect' : 'New'}: ${playerName} (${ip}) -> ${assignedTeam ? assignedTeam.name : 'NO TEAM'}`);

    // Send init message to new player with their ID and existing players
    const existingPlayers = [];
    players.forEach((player, id) => {
        if (id !== playerId) {
            existingPlayers.push({
                id,
                name: player.name || null,
                x: player.x,
                y: player.y,
                bounty: player.bounty || 0,
                shipType: player.shipType || 1,
                teamId: player.teamId || null,
                warpBeacon: sanitizeWarpBeacon(player.warpBeacon)
            });
        }
    });

    const player = players.get(playerId);
    const teamsState = getTeamsState();
    console.log(`[INIT DEBUG] Sending init to ${playerId}, teamId: ${player.teamId}, teams count: ${teamsState.length}`);

    // Collect AI bot data for init
    const aiBotsData = [];
    for (const [id, bot] of aiBots) {
        aiBotsData.push({
            id: bot.id,
            name: bot.name,
            x: bot.ship.pos.x,
            y: bot.ship.pos.y,
            angle: bot.ship.angle,
            vx: bot.ship.vel.x,
            vy: bot.ship.vel.y,
            bounty: bot.bounty,
            teamId: bot.teamId
        });
    }

    ws.send(JSON.stringify({
        type: 'init',
        playerId: playerId,
        sessionToken: session.token,
        playerName: playerName,
        teamId: player.teamId,
        players: existingPlayers,
        teams: teamsState,
        aiBots: aiBotsData,
        autoRebalanceEnabled,
        safeZone: SAFE_ZONE,
        world: { width: WORLD_WIDTH, height: WORLD_HEIGHT },
        selfWarpBeacon: sanitizeWarpBeacon(player.warpBeacon),
        shipSelectionEnabled: SHIP_SELECTION_ENABLED,
        walls: walls
    }));

    // Broadcast teams update to all players
    broadcastTeamsUpdate();

    // Notify other players about new player
    const joinData = {
        type: 'playerJoined',
        player: {
            id: playerId,
            name: player.name || null,
            x: SAFE_ZONE.x,
            y: SAFE_ZONE.y,
            bounty: player.bounty || 0,
            shipType: player.shipType || 1,
            teamId: player.teamId
        }
    };

    players.forEach((player, id) => {
        if (id !== playerId && player.ws && player.ws.readyState === WebSocket.OPEN) {
            player.ws.send(JSON.stringify(joinData));
        }
    });

    ws.on('message', function incoming(data) {
        try {
            const message = JSON.parse(data);

            // Debug: log non-frequent message types
            if (message.type !== 'playerUpdate') {
                debugLog(`[MSG] ${playerId}: ${message.type}`);
            }

            if (message.type === 'setName') {
                // Name is assigned by server at connect time — ignore client requests
                debugLog(`[MSG] ${playerId} tried to setName - denied (server-assigned)`);
            } else if (message.type === 'setTeam') {
                // Team is assigned by server at connect time — ignore client requests
                debugLog(`[MSG] ${playerId} tried to setTeam - denied (server-assigned)`);
                ws.send(JSON.stringify({ type: 'error', message: 'Team switching is disabled' }));
            } else if (message.type === 'createTeam') {
                // Only allow new teams when all existing teams are full
                if (!allTeamsFull()) {
                    ws.send(JSON.stringify({ type: 'error', message: 'Existing teams still have room' }));
                } else {
                    const teamName = message.name || null;
                    const newTeam = createTeam(teamName);
                    broadcastTeamsUpdate();
                    ws.send(JSON.stringify({ type: 'teamCreated', team: newTeam }));
                }
            } else if (message.type === 'setAutoRebalance') {
                // Toggle auto-rebalance
                autoRebalanceEnabled = !!message.enabled;
                console.log(`Auto-rebalance ${autoRebalanceEnabled ? 'enabled' : 'disabled'}`);
                broadcastTeamsUpdate();
            } else if (message.type === 'requestTeams') {
                // Send current teams state
                ws.send(JSON.stringify({
                    type: 'teamsUpdate',
                    teams: getTeamsState(),
                    autoRebalanceEnabled
                }));
            } else if (message.type === 'spawnAI') {
                // Spawn server-side AI bot
                debugLog(`[AI] Received spawnAI request from ${playerId}`);
                const count = Math.min(5, Math.max(1, Number(message.count) || 1));
                for (let i = 0; i < count; i++) {
                    const bot = spawnAIBot();
                    debugLog(`[AI] Spawned bot: ${bot ? bot.name : 'FAILED'}`);
                }
                debugLog(`[AI] Spawned ${count} AI bot(s) by request from ${playerId}`);
            } else if (message.type === 'playerUpdate') {
                const player = players.get(playerId);
                if (player) {
                    const clampedPos = clampShipPosition(message.x, message.y);
                    player.x = clampedPos.x;
                    player.y = clampedPos.y;
                    message.x = player.x;
                    message.y = player.y;
                    if (SHIP_SELECTION_ENABLED) {
                        const parsedShipType = Number(message.shipType);
                        if (Number.isFinite(parsedShipType)) {
                            const normalized = Math.min(8, Math.max(1, Math.floor(parsedShipType)));
                            player.shipType = normalized;
                            message.shipType = normalized;
                        } else if (Number.isFinite(player.shipType)) {
                            message.shipType = Math.min(8, Math.max(1, Math.floor(player.shipType)));
                        } else {
                            player.shipType = DEFAULT_SHIP_TYPE;
                            message.shipType = DEFAULT_SHIP_TYPE;
                        }
                    } else {
                        player.shipType = DEFAULT_SHIP_TYPE;
                        message.shipType = DEFAULT_SHIP_TYPE;
                    }
                    if (Number.isFinite(Number(message.energy))) {
                        player.energy = Number(message.energy);
                    }
                    if (Number.isFinite(Number(message.maxEnergy))) {
                        player.maxEnergy = Number(message.maxEnergy);
                    }
                }
                // Broadcast to all other players
                const updateData = {
                    type: 'playerUpdate',
                    id: playerId,
                    ...message
                };

                players.forEach((player, id) => {
                    if (id !== playerId && player.ws && player.ws.readyState === WebSocket.OPEN) {
                        player.ws.send(JSON.stringify(updateData));
                    }
                });
            } else if (message.type === 'bomb') {
                const bombData = {
                    type: 'bomb',
                    playerId,
                    x: Number(message.x),
                    y: Number(message.y),
                    vx: Number(message.vx),
                    vy: Number(message.vy),
                    bombType: message.bombType,
                    color: message.color,
                    weaponLevel: message.weaponLevel,
                    isMine: !!message.isMine,
                    createdAt: message.createdAt,
                    bombId: message.bombId
                };

                if (!Number.isFinite(bombData.x) || !Number.isFinite(bombData.y) ||
                    !Number.isFinite(bombData.vx) || !Number.isFinite(bombData.vy)) {
                    return;
                }

                players.forEach((playerEntry, id) => {
                    if (id !== playerId && playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                        playerEntry.ws.send(JSON.stringify(bombData));
                    }
                });
            } else if (message.type === 'bullet') {
                const bulletData = {
                    type: 'bullet',
                    playerId,
                    x: Number(message.x),
                    y: Number(message.y),
                    vx: Number(message.vx),
                    vy: Number(message.vy),
                    weaponLevel: Number(message.weaponLevel) || 0
                };

                if (!Number.isFinite(bulletData.x) || !Number.isFinite(bulletData.y) ||
                    !Number.isFinite(bulletData.vx) || !Number.isFinite(bulletData.vy)) {
                    return;
                }

                players.forEach((playerEntry, id) => {
                    if (id !== playerId && playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                        playerEntry.ws.send(JSON.stringify(bulletData));
                    }
                });
            } else if (message.type === 'burst') {
                const burstX = Number(message.x);
                const burstY = Number(message.y);
                if (!Number.isFinite(burstX) || !Number.isFinite(burstY)) {
                    return;
                }

                const burstData = {
                    type: 'burst',
                    playerId,
                    x: burstX,
                    y: burstY,
                    radius: Number(message.radius),
                    force: Number(message.force),
                    shipSpeedMultiplier: Number(message.shipSpeedMultiplier),
                    bombSpeedCap: Number(message.bombSpeedCap),
                    bulletSpeedCap: Number(message.bulletSpeedCap),
                    shipBoostDuration: Number(message.shipBoostDuration)
                };

                players.forEach((playerEntry) => {
                    if (playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                        playerEntry.ws.send(JSON.stringify(burstData));
                    }
                });
            } else if (message.type === 'warpToSafe') {
                const player = players.get(playerId);
                if (!player) {
                    return;
                }

                const reportedEnergy = Number(message.energy);
                if (Number.isFinite(reportedEnergy)) {
                    player.energy = reportedEnergy;
                }
                const reportedMaxEnergy = Number(message.maxEnergy);
                if (Number.isFinite(reportedMaxEnergy)) {
                    player.maxEnergy = reportedMaxEnergy;
                }

                const effectiveMaxEnergy = Number.isFinite(player.maxEnergy) ? player.maxEnergy : DEFAULT_MAX_ENERGY;
                const effectiveEnergy = Number.isFinite(player.energy) ? player.energy : effectiveMaxEnergy;
                const tolerance = Math.max(ENERGY_TOLERANCE, effectiveMaxEnergy * 0.001);

                if (!Number.isFinite(effectiveEnergy) || effectiveEnergy + tolerance < effectiveMaxEnergy) {
                    if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                        player.ws.send(JSON.stringify({
                            type: 'warpDenied',
                            reason: 'insufficientEnergy'
                        }));
                    }
                    return;
                }

                player.x = SAFE_ZONE.x;
                player.y = SAFE_ZONE.y;

                const warpData = {
                    type: 'playerWarped',
                    playerId,
                    x: SAFE_ZONE.x,
                    y: SAFE_ZONE.y,
                    energy: effectiveEnergy,
                    maxEnergy: effectiveMaxEnergy,
                    serverTimestamp: Date.now()
                };

                players.forEach((playerEntry) => {
                    if (playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                        playerEntry.ws.send(JSON.stringify(warpData));
                    }
                });
            } else if (message.type === 'warpSet') {
                const player = players.get(playerId);
                if (!player) {
                    return;
                }

                const rawX = Number(message.x);
                const rawY = Number(message.y);
                if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({
                            type: 'warpSetFailed',
                            playerId,
                            reason: 'invalid'
                        }));
                    }
                    return;
                }

                const clampedPos = clampShipPosition(rawX, rawY);
                if (isInSafeZone(clampedPos.x, clampedPos.y)) {
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({
                            type: 'warpSetFailed',
                            playerId,
                            reason: 'safezone'
                        }));
                    }
                    return;
                }

                const beaconId = typeof message.beaconId === 'string'
                    ? message.beaconId
                    : `warp_${Date.now().toString(36)}`;
                const createdAt = Date.now();
                player.warpBeacon = {
                    id: beaconId,
                    x: clampedPos.x,
                    y: clampedPos.y,
                    createdAt,
                    expiresAt: createdAt + WARP_BEACON_LIFETIME_MS
                };

                const payload = {
                    type: 'warpSet',
                    playerId,
                    beaconId,
                    x: player.warpBeacon.x,
                    y: player.warpBeacon.y,
                    createdAt: player.warpBeacon.createdAt,
                    expiresAt: player.warpBeacon.expiresAt
                };

                players.forEach((playerEntry) => {
                    if (playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                        playerEntry.ws.send(JSON.stringify(payload));
                    }
                });
            } else if (message.type === 'warpActivate') {
                const player = players.get(playerId);
                if (!player || !player.warpBeacon) {
                    return;
                }

                if (typeof message.beaconId === 'string' && message.beaconId !== player.warpBeacon.id) {
                    return;
                }

                const now = Date.now();
                if (now > player.warpBeacon.expiresAt) {
                    const expiredPayload = {
                        type: 'warpExpired',
                        playerId,
                        beaconId: player.warpBeacon.id
                    };
                    player.warpBeacon = null;
                    players.forEach((playerEntry) => {
                        if (playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                            playerEntry.ws.send(JSON.stringify(expiredPayload));
                        }
                    });
                    return;
                }

                const clampedPos = clampShipPosition(player.warpBeacon.x, player.warpBeacon.y);
                player.x = clampedPos.x;
                player.y = clampedPos.y;
                const beaconId = player.warpBeacon.id;
                player.warpBeacon = null;

                const payload = {
                    type: 'warpActivate',
                    playerId,
                    beaconId,
                    x: clampedPos.x,
                    y: clampedPos.y
                };

                players.forEach((playerEntry) => {
                    if (playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                        playerEntry.ws.send(JSON.stringify(payload));
                    }
                });
            } else if (message.type === 'warpExpired') {
                const player = players.get(playerId);
                if (!player || !player.warpBeacon) {
                    return;
                }

                if (typeof message.beaconId === 'string' && message.beaconId !== player.warpBeacon.id) {
                    return;
                }

                const beaconId = player.warpBeacon.id;
                player.warpBeacon = null;

                const payload = {
                    type: 'warpExpired',
                    playerId,
                    beaconId
                };

                players.forEach((playerEntry) => {
                    if (playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                        playerEntry.ws.send(JSON.stringify(payload));
                    }
                });
            } else if (message.type === 'mineDislodged') {
                const bombId = typeof message.bombId === 'string' ? message.bombId : null;
                if (!bombId) {
                    return;
                }
                const notice = {
                    type: 'mineDislodged',
                    bombId,
                    playerId
                };
                players.forEach((playerEntry) => {
                    if (playerEntry.ws && playerEntry.ws.readyState === WebSocket.OPEN) {
                        playerEntry.ws.send(JSON.stringify(notice));
                    }
                });
            } else if (message.type === 'playerDamage') {
                // Forward damage message to target player
                const targetPlayer = players.get(message.targetId);
                if (!targetPlayer || !targetPlayer.ws || targetPlayer.ws.readyState !== WebSocket.OPEN) {
                    return;
                }

                const targetX = Number(targetPlayer.x);
                const targetY = Number(targetPlayer.y);
                if (isInSafeZone(targetX, targetY)) {
                    return;
                }

                const attacker = players.get(playerId);
                const attackerX = attacker ? Number(attacker.x) : NaN;
                const attackerY = attacker ? Number(attacker.y) : NaN;
                if (isInSafeZone(attackerX, attackerY)) {
                    return;
                }

                targetPlayer.ws.send(JSON.stringify(message));
            } else if (message.type === 'bombDamage') {
                // Forward bomb damage message to target player
                const targetPlayer = players.get(message.targetId);
                if (!targetPlayer || !targetPlayer.ws || targetPlayer.ws.readyState !== WebSocket.OPEN) {
                    return;
                }

                const targetX = Number(targetPlayer.x);
                const targetY = Number(targetPlayer.y);
                if (isInSafeZone(targetX, targetY)) {
                    return;
                }

                const attacker = players.get(playerId);
                const attackerX = attacker ? Number(attacker.x) : NaN;
                const attackerY = attacker ? Number(attacker.y) : NaN;
                if (isInSafeZone(attackerX, attackerY)) {
                    return;
                }

                targetPlayer.ws.send(JSON.stringify(message));
            } else if (message.type === 'aiDamage') {
                // Handle damage to server AI bot
                const bot = aiBots.get(message.targetId);
                if (!bot || !bot.ship || !bot.ship.alive) {
                    return;
                }

                // Calculate damage based on bullet level
                const damageLevels = [110, 130, 150];
                const bulletLevel = Math.max(0, Math.min(message.bulletLevel || 0, 2));
                const damage = damageLevels[bulletLevel];

                bot.ship.energy -= damage;
                debugLog(`[AI DAMAGE] Bot ${message.targetId} hit by ${playerId}, damage: ${damage}, energy: ${bot.ship.energy}`);

                if (bot.ship.energy <= 0) {
                    bot.ship.alive = false;
                    debugLog(`[AI KILLED] Bot ${message.targetId} killed by ${playerId}`);

                    // Broadcast AI death
                    const deathMsg = JSON.stringify({
                        type: 'aiKilled',
                        botId: message.targetId,
                        killerId: playerId
                    });
                    players.forEach((p) => {
                        if (p.ws && p.ws.readyState === WebSocket.OPEN) {
                            p.ws.send(deathMsg);
                        }
                    });

                    // Respawn after delay
                    setTimeout(() => {
                        if (bot.ship) {
                            const margin = 300;
                            let x, y, attempts = 0;
                            do {
                                x = margin + Math.random() * (WORLD_WIDTH - margin * 2);
                                y = PLAYFIELD_TOP + margin + Math.random() * (PLAYFIELD_BOTTOM - PLAYFIELD_TOP - margin * 2);
                                attempts++;
                            } while (isInSafeZone(x, y) && attempts < 50);

                            bot.ship.pos.x = x;
                            bot.ship.pos.y = y;
                            bot.ship.vel = { x: 0, y: 0 };
                            bot.ship.energy = DEFAULT_MAX_ENERGY;
                            bot.ship.alive = true;
                            debugLog(`[AI RESPAWN] Bot ${message.targetId} respawned at ${x.toFixed(0)},${y.toFixed(0)}`);
                        }
                    }, 3000);
                }
            } else if (message.type === 'bombExplosion') {
                // Broadcast bomb explosion to all other players
                const explosionData = {
                    type: 'bombExplosion',
                    playerId: playerId,
                    ...message
                };

                players.forEach((player, id) => {
                    if (id !== playerId && player.ws && player.ws.readyState === WebSocket.OPEN) {
                        player.ws.send(JSON.stringify(explosionData));
                    }
                });
            } else if (message.type === 'bountyUpdate') {
                const parsedBounty = Number(message.bounty);
                const bountyValue = Number.isFinite(parsedBounty) ? Math.max(0, Math.floor(parsedBounty)) : 0;

                const player = players.get(playerId);
                if (player) {
                    player.bounty = bountyValue;
                }

                const updateData = {
                    type: 'bountyUpdate',
                    playerId: playerId,
                    bounty: bountyValue
                };

                players.forEach((player) => {
                    if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                        player.ws.send(JSON.stringify(updateData));
                    }
                });
            } else if (message.type === 'shipChange') {
                const player = players.get(playerId);
                if (player && typeof message.shipType === 'number') {
                    player.shipType = message.shipType;

                    const changeData = {
                        type: 'shipChange',
                        playerId,
                        shipType: message.shipType
                    };

                    players.forEach((p, id) => {
                        if (id !== playerId && p.ws && p.ws.readyState === WebSocket.OPEN) {
                            p.ws.send(JSON.stringify(changeData));
                        }
                    });
                }
            } else if (message.type === 'wall') {
                // Store and broadcast wall deployment
                if (Number.isFinite(message.x) && Number.isFinite(message.y) && Number.isFinite(message.angle)) {
                    const wallData = {
                        type: 'wall',
                        playerId,
                        x: Number(message.x),
                        y: Number(message.y),
                        angle: Number(message.angle)
                    };

                    walls.push({
                        playerId,
                        x: wallData.x,
                        y: wallData.y,
                        angle: wallData.angle,
                        createdAt: Date.now()
                    });

                    // Broadcast to all players
                    players.forEach((player) => {
                        if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                            player.ws.send(JSON.stringify(wallData));
                        }
                    });
                }
            } else if (message.type === 'playerKilled') {
                const parsedVictimBounty = Number(message.victimBounty);
                const parsedKillerBounty = Number(message.killerBounty);
                const victimBounty = Number.isFinite(parsedVictimBounty) ? Math.max(0, Math.floor(parsedVictimBounty)) : null;
                const killerBounty = Number.isFinite(parsedKillerBounty) ? Math.max(0, Math.floor(parsedKillerBounty)) : null;

                const player = players.get(playerId);
                if (player && victimBounty !== null) {
                    player.bounty = victimBounty;
                }
                let warpExpiredPayload = null;
                if (player && player.warpBeacon) {
                    warpExpiredPayload = {
                        type: 'warpExpired',
                        playerId,
                        beaconId: player.warpBeacon.id
                    };
                    player.warpBeacon = null;
                }
                const killerPlayer = message.killerId ? players.get(message.killerId) : null;
                if (killerPlayer && killerBounty !== null) {
                    killerPlayer.bounty = killerBounty;
                    // Update persistent session stats
                    if (killerPlayer.sessionToken) {
                        const killerSession = sessions.get(killerPlayer.sessionToken);
                        if (killerSession) {
                            killerSession.totalKills = (killerSession.totalKills || 0) + 1;
                            killerSession.totalBounty = killerBounty;
                            scheduleSave();
                        }
                    }
                }

                const deathData = {
                    type: 'playerKilled',
                    victimId: playerId,
                    killerId: message.killerId || null,
                    victimBounty,
                    killerBounty
                };

                players.forEach((player) => {
                    if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                        player.ws.send(JSON.stringify(deathData));
                        if (warpExpiredPayload) {
                            player.ws.send(JSON.stringify(warpExpiredPayload));
                        }
                    }
                });
            }
        } catch (error) {
            console.error('Error parsing message:', error);
        }
    });

    ws.on('close', function() {
        const departing = players.get(playerId);
        const displayName = departing?.name ? `${departing.name} (${playerId})` : playerId;
        console.log(`Player ${displayName} disconnected`);

        // Save session state before cleanup
        if (departing && departing.sessionToken) {
            const sess = sessions.get(departing.sessionToken);
            if (sess) {
                sess.totalBounty = departing.bounty || 0;
                sess.teamId = departing.teamId;
                sess.lastSeen = Date.now();
                scheduleSave();
            }
        }

        // Remove from team
        if (departing && departing.teamId) {
            const team = teams.get(departing.teamId);
            if (team) {
                team.members.delete(playerId);
            }
        }

        let warpExpiredPayload = null;
        if (departing && departing.warpBeacon) {
            warpExpiredPayload = {
                type: 'warpExpired',
                playerId,
                beaconId: departing.warpBeacon.id
            };
        }
        players.delete(playerId);

        // Notify other players
        const disconnectData = {
            type: 'playerDisconnected',
            id: playerId
        };

        players.forEach((player) => {
            if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                player.ws.send(JSON.stringify(disconnectData));
                if (warpExpiredPayload) {
                    player.ws.send(JSON.stringify(warpExpiredPayload));
                }
            }
        });

        // Broadcast updated teams
        broadcastTeamsUpdate();
    });

    ws.on('error', function(error) {
        console.error(`WebSocket error for player ${playerId}:`, error);
        const erroredPlayer = players.get(playerId);
        let warpExpiredPayload = null;
        if (erroredPlayer && erroredPlayer.warpBeacon) {
            warpExpiredPayload = {
                type: 'warpExpired',
                playerId,
                beaconId: erroredPlayer.warpBeacon.id
            };
        }
        players.delete(playerId);
        if (warpExpiredPayload) {
            players.forEach((player) => {
                if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                    player.ws.send(JSON.stringify(warpExpiredPayload));
                }
            });
        }
    });
});

setInterval(() => {
    const now = Date.now();
    players.forEach((player) => {
        if (player.warpBeacon && now > player.warpBeacon.expiresAt) {
            const payload = {
                type: 'warpExpired',
                playerId: player.id,
                beaconId: player.warpBeacon.id
            };
            player.warpBeacon = null;
            players.forEach((recipient) => {
                if (recipient.ws && recipient.ws.readyState === WebSocket.OPEN) {
                    recipient.ws.send(JSON.stringify(payload));
                }
            });
        }
    });
}, 1000);

const PORT = 8443;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`HTTPS server running on https://0.0.0.0:${PORT}`);
    console.log(`WebSocket server running on wss://0.0.0.0:${PORT}`);
});
