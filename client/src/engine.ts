import { GAME_CONSTANTS, TEAM_LOADOUT, getUnitDefinition } from './config';
import { add, clampMagnitude, distance, length, normalize, rotate, scale, subtract } from './math';
import type {
  DragAction,
  GameState,
  SimulationFrame,
  SimulationResult,
  SimulationFrameProjectile,
  SimulationFrameZone,
  GameMode,
  TeamId,
  TurnOrderState,
  UnitDefinition,
  UnitState,
  Vector,
  ZoneState,
  StatusEffect,
  MapDefinition,
} from './types';

const PLAYER_TEAM: TeamId = 0;
const BOT_TEAM: TeamId = 1;

interface EngineListeners {
  onState(state: GameState): void;
  onFrame(frame: SimulationFrame): void;
}

interface UnitClone extends UnitState {
  velocity: Vector;
}

interface ProjectileState {
  id: string;
  position: Vector;
  velocity: Vector;
  remainingDistance: number;
  radius: number;
  damage: number;
  knockback: number;
  ownerTeam: TeamId;
  color: string;
}

type ZoneClone = ZoneState;

interface UnitSnapshot {
  hp: number;
  alive: boolean;
  team: TeamId;
  position: Vector;
}

interface QueuedNetworkAction {
  action: DragAction;
  team: TeamId;
}

/** A unit hitting an interior wall in a simulated move: its speed into the wall face and along it. */
interface WallImpact {
  unitId: string;
  intoFace: number;
  alongFace: number;
}

/** Distances to one spot by the shortest way around the interior walls, cell by cell. */
interface PathField {
  distances: Float64Array;
  columns: number;
  rows: number;
}

// Grid cell, in map units, of the bot's paths around walls.
const PATH_CELL = 16;
// The bot aims blends toward at most this many lakes per enemy, the nearest.
const BOT_LAKES_PER_ENEMY = 6;

export class GameEngine {
  private state: GameState;
  private listeners: EngineListeners;
  private pendingBotTimeout: number | null = null;
  private projectileCounter = 0;
  private zoneCounter = 0;
  private map: MapDefinition;
  private readonly loadout: string[];
  private mode: GameMode;
  private playerTeam: TeamId;
  private onlineReady = true;
  private turnCounter = 0;
  // Bumped whenever the state is replaced, so a shot still animating on the old
  // state stops instead of writing its frames and result into the new one.
  private animationGeneration = 0;
  private queuedNetworkActions: QueuedNetworkAction[] = [];
  // The grid cells interior walls cover, for the bot's paths, kept per map.
  private pathBlockedCells: { map: MapDefinition; cells: Uint8Array } | null = null;

  constructor(
    listeners: EngineListeners,
    map: MapDefinition,
    loadout: string[] = TEAM_LOADOUT,
    mode: GameMode = 'bot',
    playerTeam: TeamId = PLAYER_TEAM
  ) {
    this.listeners = listeners;
    this.map = structuredClone(map);
    this.loadout = [...loadout];
    this.mode = mode;
    this.playerTeam = mode === 'online' ? playerTeam : PLAYER_TEAM;
    this.turnCounter = 0;
    this.state = this.createInitialState();
  }

  startNewGame(map?: MapDefinition, mode?: GameMode, playerTeam?: TeamId): void {
    if (this.pendingBotTimeout) {
      window.clearTimeout(this.pendingBotTimeout);
      this.pendingBotTimeout = null;
    }
    this.animationGeneration += 1;
    this.projectileCounter = 0;
    this.zoneCounter = 0;
    if (mode) {
      this.mode = mode;
    }
    if (map) {
      this.map = structuredClone(map);
    }
    if (this.mode !== 'online') {
      // Only online play can seat the local player on Team Two. Bot and hotseat
      // always seat them on Team One (the bot is hard-wired to Team Two), so a
      // team left over from an online match must not carry into those modes.
      this.playerTeam = PLAYER_TEAM;
    } else if (playerTeam !== undefined) {
      this.playerTeam = playerTeam;
    }
    this.turnCounter = 0;
    this.queuedNetworkActions = [];
    this.state = this.createInitialState();
    this.emitState();
  }

  setPlayerTeam(team: TeamId): void {
    this.playerTeam = team;
  }

  setOnlineReady(ready: boolean): void {
    this.onlineReady = ready;
  }

  getPlayerTeam(): TeamId {
    return this.playerTeam;
  }

  getTurnCounter(): number {
    return this.turnCounter;
  }

  syncOnlineState(state: GameState, turnCounter: number): void {
    if (this.mode !== 'online') {
      return;
    }
    this.animationGeneration += 1;
    this.state = structuredClone(state);
    this.turnCounter = Math.max(0, Math.floor(turnCounter));
    this.queuedNetworkActions = [];
    this.emitState();
  }

  private getOpponentTeam(team: TeamId): TeamId {
    return team === PLAYER_TEAM ? BOT_TEAM : PLAYER_TEAM;
  }

  private resolveZoneColor(spec: NonNullable<UnitDefinition['aoe']>, team: TeamId): string {
    const fromTeam = spec.teamColors?.[team];
    return fromTeam ?? spec.color;
  }

  getSnapshot(): GameState {
    return structuredClone(this.state);
  }

  getActiveUnit(): UnitState | null {
    return this.findNextAlive(this.state.activeTeam).unit;
  }

  canPlayerAct(): boolean {
    if (this.state.phase !== 'aim' || this.state.winner) {
      return false;
    }
    if (this.mode === 'hotseat') {
      return true;
    }
    if (this.mode === 'online' && !this.onlineReady) {
      return false;
    }
    return this.state.activeTeam === this.playerTeam;
  }

  beginPlayerAction(actionVector: Vector): void {
    const action = this.createActionFromVector(actionVector);
    if (!action) return;
    const actingTeam = this.state.activeTeam;
    if (this.mode === 'bot' && actingTeam !== this.playerTeam) {
      return;
    }
    if (this.mode === 'online') {
      return;
    }
    this.executeAction(action, actingTeam);
  }

  createActionFromVector(actionVector: Vector): DragAction | null {
    if (!this.canPlayerAct()) return null;
    const actingTeam = this.state.activeTeam;
    const unit = this.getActiveUnit();
    if (!unit) {
      this.handleWin(this.getOpponentTeam(actingTeam));
      return null;
    }
    const drag = clampMagnitude(actionVector, unit.def.maxPower);
    const power = length(drag);
    return {
      unitId: unit.id,
      power,
      vector: drag,
    };
  }

  beginNetworkAction(action: DragAction, actingTeam: TeamId): boolean {
    if (this.mode !== 'online') {
      return false;
    }
    if (this.state.winner || this.state.phase === 'ended') {
      return false;
    }
    this.queuedNetworkActions.push({ action: structuredClone(action), team: actingTeam });
    this.processQueuedNetworkAction();
    return true;
  }

  private scheduleBot(): void {
    if (this.mode !== 'bot') return;
    if (this.state.phase !== 'bot-planning' || this.state.winner) return;
    if (this.pendingBotTimeout) {
      window.clearTimeout(this.pendingBotTimeout);
    }
    this.pendingBotTimeout = window.setTimeout(() => {
      this.pendingBotTimeout = null;
      const unitInfo = this.findNextAlive(BOT_TEAM);
      if (!unitInfo.unit) {
        this.handleWin(this.playerTeam);
        return;
      }
      const botAction = this.createBotAction(unitInfo.unit);
      this.executeAction(botAction, BOT_TEAM);
    }, 650);
  }

  private executeAction(action: DragAction, actingTeam: TeamId): void {
    const unit = this.state.units.find((u) => u.id === action.unitId && u.alive);
    if (!unit) return;
    const order = this.state.orders[actingTeam];
    const actingIndex = order.queue.indexOf(action.unitId);
    if (actingIndex !== -1) {
      order.nextIndex = actingIndex;
    }
    this.state.phase = 'animating';
    this.emitState();

    const result = this.simulateAction(action);
    this.animate(result, actingTeam);
  }

  private animate(result: SimulationResult, actingTeam: TeamId): void {
    const frames = result.frames;
    const generation = this.animationGeneration;
    const playNext = (index: number) => {
      if (generation !== this.animationGeneration) {
        return;
      }
      if (index >= frames.length) {
        this.finalize(result, actingTeam);
        return;
      }
      this.listeners.onFrame(frames[index]);
      this.applyFrame(frames[index]);
      this.emitState();
      window.requestAnimationFrame(() => playNext(index + 1));
    };
    playNext(0);
  }

  private finalize(result: SimulationResult, actingTeam: TeamId): void {
    this.applyFinalUnits(result.finalUnits);
    const deathOutcome = this.registerDeaths(result.deaths);
    if (deathOutcome !== null) {
      // The shot that ends the game still counts as a turn: online clients
      // report every shot under the server's turn number, this one included,
      // so both screens are synced to the same final state.
      this.turnCounter += 1;
      if (deathOutcome === 'draw') {
        this.handleDraw();
      } else {
        this.handleWin(this.getOpponentTeam(deathOutcome));
      }
      return;
    }
    this.addZones(result.zonesToAdd);
    this.applyStatusInflictions(result.inflictedStatuses);

    const actedOrder = this.state.orders[actingTeam];
    actedOrder.nextIndex = (actedOrder.nextIndex + 1) % actedOrder.queue.length;

    if (actingTeam === BOT_TEAM) {
      this.reduceZoneDurationsAfterRound();
    }
    this.cleanupExpiredZones();

    const otherTeam: TeamId = this.getOpponentTeam(actingTeam);
    this.state.activeTeam = otherTeam;

    // A round is one turn from each team, so it advances when control returns to
    // Team One. It must not depend on the local player's team: both online
    // clients have to agree on it.
    if (this.state.activeTeam === PLAYER_TEAM) {
      this.state.round += 1;
    }

    this.turnCounter += 1;
    const statusOutcome = this.applyTurnStartEffects(this.state.activeTeam);
    if (statusOutcome === 'draw') {
      this.handleDraw();
      return;
    }
    if (statusOutcome !== null) {
      const losingTeam = statusOutcome as TeamId;
      const winner = this.getOpponentTeam(losingTeam);
      this.handleWin(winner);
      return;
    }

    const otherAlive = this.hasAliveUnits(otherTeam);
    const actingAlive = this.hasAliveUnits(actingTeam);
    if (!otherAlive && !actingAlive) {
      this.handleDraw();
      return;
    }
    if (!otherAlive) {
      this.handleWin(actingTeam);
      return;
    }
    if (!actingAlive) {
      this.handleWin(otherTeam);
      return;
    }

    if (this.mode === 'bot' && this.state.activeTeam === BOT_TEAM) {
      this.state.phase = 'bot-planning';
      this.emitState();
      this.scheduleBot();
    } else {
      this.state.phase = 'aim';
      this.emitState();
      this.processQueuedNetworkAction();
    }
  }

  private processQueuedNetworkAction(): void {
    if (this.mode !== 'online' || this.state.winner !== null) {
      return;
    }
    while (this.state.phase === 'aim' && this.queuedNetworkActions.length > 0) {
      const next = this.queuedNetworkActions[0];
      if (!next) {
        return;
      }
      if (next.team !== this.state.activeTeam) {
        return;
      }
      this.queuedNetworkActions.shift();
      this.executeAction(next.action, next.team);
      return;
    }
  }

  private applyFrame(frame: SimulationFrame): void {
    this.state.activeProjectiles = frame.projectiles;
    this.state.activeZones = frame.zones;
    for (const unitFrame of frame.units) {
      const unit = this.state.units.find((u) => u.id === unitFrame.id);
      if (!unit) continue;
      unit.position.x = unitFrame.x;
      unit.position.y = unitFrame.y;
      unit.hp = unitFrame.hp;
      unit.alive = unitFrame.alive;
    }
  }

  private applyFinalUnits(finalUnits: UnitState[]): void {
    this.state.activeProjectiles = [];
    this.refreshPersistentZoneVisuals();
    for (const finalUnit of finalUnits) {
      const unit = this.state.units.find((u) => u.id === finalUnit.id);
      if (!unit) continue;
      unit.position = { ...finalUnit.position };
      unit.velocity = { ...finalUnit.velocity };
      unit.hp = finalUnit.hp;
      unit.alive = finalUnit.alive;
    }
  }

  private registerDeaths(deaths: string[]): TeamId | 'draw' | null {
    if (deaths.length === 0) return null;
    let outcome: TeamId | 'draw' | null = null;
    for (const unitId of deaths) {
      const unit = this.state.units.find((u) => u.id === unitId);
      if (!unit) continue;
      unit.alive = false;
      this.state.graves.push({
        position: { ...unit.position },
        team: unit.team,
      });
      if (unit.def.loseOnDeath) {
        if (outcome === null) {
          outcome = unit.team;
        } else if (outcome !== unit.team) {
          outcome = 'draw';
        }
      }
    }
    if (deaths.length) {
      this.state.statuses = this.state.statuses.filter((status) => !deaths.includes(status.unitId));
    }
    return outcome;
  }

  private simulateAction(action: DragAction, wallImpacts?: WallImpact[]): SimulationResult {
    const clones: UnitClone[] = this.state.units.map((unit) => ({
      ...structuredClone(unit),
      velocity: { x: 0, y: 0 },
    }));

    const aliveAtStart = new Set(clones.filter((unit) => unit.alive).map((unit) => unit.id));

    const existingZones: ZoneClone[] = this.state.zones.map((zone) => structuredClone(zone));
    const zoneClones: ZoneClone[] = [...existingZones];
    const frameList: SimulationFrame[] = [];
    const inflictedStatuses = new Map<string, StatusEffect>();
    const activeStatusSnapshot = new Map<string, StatusEffect>();
    for (const status of this.state.statuses) {
      this.ensureStatusMetadata(status);
      if (this.isStatusActive(status)) {
        activeStatusSnapshot.set(status.unitId, { ...status });
      }
    }

    const attacker = clones.find((u) => u.id === action.unitId);
    if (!attacker) {
      return {
        frames: [],
        finalUnits: this.cloneFinalUnits(clones),
        deaths: [],
        zonesToAdd: [],
        inflictedStatuses: [],
      };
    }

    const map = this.map;
    const launchDir = normalize(action.vector);
    const launchSpeed = action.power * GAME_CONSTANTS.dragPowerScale;
    attacker.velocity = scale(launchDir, launchSpeed);

    const activeVelocities = new Map<string, Vector>();
    if (launchSpeed > 0) {
      activeVelocities.set(attacker.id, { ...attacker.velocity });
    }

    const projectiles: ProjectileState[] = [];
    if (attacker.def.projectile && launchSpeed > 0) {
      const spec = attacker.def.projectile;
      const projectileColor = spec.teamColors?.[attacker.team] ?? spec.color;
      const projectile: ProjectileState = {
        id: `proj-${this.projectileCounter++}`,
        position: { ...attacker.position },
        velocity: scale(launchDir, spec.speed),
        remainingDistance: spec.maxDistance,
        radius: spec.radius,
        damage: spec.damage,
        knockback: spec.knockback,
        ownerTeam: attacker.team,
        color: projectileColor,
      };
      projectiles.push(projectile);
    }

    const newZones: ZoneState[] = [];
    if (attacker.def.aoe && launchSpeed > 0) {
      const spec = attacker.def.aoe;
      const placementDistance = Math.min(spec.placementRange, action.power * spec.travelScale);
      const desiredCenter = add(attacker.position, scale(launchDir, placementDistance));
      const center = {
        x: Math.min(map.width - spec.radius, Math.max(spec.radius, desiredCenter.x)),
        y: Math.min(map.height - spec.radius, Math.max(spec.radius, desiredCenter.y)),
      };
      const zone: ZoneState = {
        id: `zone-${this.zoneCounter++}`,
        center,
        radius: spec.radius,
        ownerTeam: attacker.team,
        remainingTurns: spec.duration,
        maxTurns: spec.duration,
        dotDamage: spec.dotDamage,
        dotDuration: spec.dotDuration,
        color: this.resolveZoneColor(spec, attacker.team),
      };
      newZones.push(zone);
      zoneClones.push(zone);
    }

    const processedZoneHits = new Set<string>();
    const damagedUnits = new Set<string>();
    const collisionDamageImmunities = new Set<string>();

    const registerZoneContact = (unit: UnitClone, zone: ZoneClone) => {
      if (!unit.alive || unit.team === zone.ownerTeam) return;
      const key = `${zone.id}:${unit.id}`;
      if (processedZoneHits.has(key)) return;
      processedZoneHits.add(key);

      const existingEffect = inflictedStatuses.get(unit.id) ?? activeStatusSnapshot.get(unit.id);
      if (existingEffect) {
        if (this.isStatusActive(existingEffect) && existingEffect.damagePerTurn >= zone.dotDamage) {
          return;
        }
      }

      const newEffect = this.createStatusEffect(unit.id, zone.dotDuration, zone.dotDamage);
      inflictedStatuses.set(unit.id, newEffect);
      activeStatusSnapshot.set(unit.id, { ...newEffect });
    };

    const checkZoneContacts = () => {
      for (const zone of zoneClones) {
        for (const clone of clones) {
          if (!clone.alive || clone.team === zone.ownerTeam) continue;
          const dist = distance(clone.position, zone.center);
          if (dist <= zone.radius + clone.def.radius * 0.5) {
            registerZoneContact(clone, zone);
          }
        }
      }
    };

    checkZoneContacts();

    const maxSteps = Math.floor(GAME_CONSTANTS.maxSimulationSeconds / GAME_CONSTANTS.timeStep);

    for (let step = 0; step < maxSteps; step += 1) {
      const collisionDamageMemory = new Set<string>();
      for (const clone of clones) {
        const currentVel = activeVelocities.get(clone.id);
        if (!currentVel) continue;
        clone.position = add(clone.position, scale(currentVel, GAME_CONSTANTS.timeStep));
      }

      for (let i = projectiles.length - 1; i >= 0; i -= 1) {
        const projectile = projectiles[i];
        const stepVector = scale(projectile.velocity, GAME_CONSTANTS.timeStep);
        projectile.position = add(projectile.position, stepVector);
        projectile.remainingDistance -= length(stepVector);

        let remove = projectile.remainingDistance <= 0 ||
          !this.pointInsideCircleBounds(projectile.position, projectile.radius);

        if (!remove) {
          for (const wall of map.walls) {
            if (this.pointInRect(projectile.position, wall)) {
              remove = true;
              break;
            }
          }
        }

        if (!remove) {
          for (const clone of clones) {
            if (!clone.alive || clone.team === projectile.ownerTeam) continue;
            const dist = distance(projectile.position, clone.position);
            if (dist <= projectile.radius + clone.def.radius) {
              clone.hp = Math.max(0, clone.hp - projectile.damage);
              if (clone.hp === 0) {
                clone.alive = false;
                activeVelocities.delete(clone.id);
              }
              const knockDir = normalize(subtract(clone.position, projectile.position));
              const knockVec = scale(knockDir, projectile.knockback * (1 - clone.def.resistance));
              const current = activeVelocities.get(clone.id) ?? { x: 0, y: 0 };
              activeVelocities.set(clone.id, add(current, knockVec));
              remove = true;
              break;
            }
          }
        }

        if (remove) {
          projectiles.splice(i, 1);
        }
      }

      for (const clone of clones) {
        if (!clone.alive) {
          activeVelocities.delete(clone.id);
          continue;
        }
        const currentVel = activeVelocities.get(clone.id);
        if (!currentVel) continue;
        const radius = clone.def.radius;
        if (clone.position.x - radius < 0) {
          clone.position.x = radius;
          currentVel.x = -currentVel.x * GAME_CONSTANTS.wallBounce;
        }
        if (clone.position.x + radius > map.width) {
          clone.position.x = map.width - radius;
          currentVel.x = -currentVel.x * GAME_CONSTANTS.wallBounce;
        }
        if (clone.position.y - radius < 0) {
          clone.position.y = radius;
          currentVel.y = -currentVel.y * GAME_CONSTANTS.wallBounce;
        }
        if (clone.position.y + radius > map.height) {
          clone.position.y = map.height - radius;
          currentVel.y = -currentVel.y * GAME_CONSTANTS.wallBounce;
        }
      }

      for (const clone of clones) {
        if (!clone.alive) continue;
        const currentVel = activeVelocities.get(clone.id);
        const moving = Boolean(currentVel);
        for (const other of clones) {
          if (clone.id === other.id || !other.alive) continue;
          const dist = distance(clone.position, other.position);
          const minDist = clone.def.radius + other.def.radius;
          if (dist === 0 || dist >= minDist) continue;
          const dir = normalize(subtract(other.position, clone.position));
          const overlap = minDist - dist;
          const cloneImmovable = clone.def.controllable === false;
          const otherImmovable = other.def.controllable === false;
          if (cloneImmovable && otherImmovable) {
            continue;
          }
          if (cloneImmovable) {
            other.position = add(other.position, scale(dir, overlap));
          } else if (otherImmovable) {
            clone.position = add(clone.position, scale(dir, -overlap));
          } else {
            clone.position = add(clone.position, scale(dir, -overlap / 2));
            other.position = add(other.position, scale(dir, overlap / 2));
          }

          if (clone.team === other.team) {
            const shove = scale(dir, 40);
            if (!cloneImmovable) {
              const newVelA = add(activeVelocities.get(clone.id) ?? { x: 0, y: 0 }, scale(shove, -0.5));
              activeVelocities.set(clone.id, newVelA);
            }
            if (!otherImmovable) {
              const newVelB = add(activeVelocities.get(other.id) ?? { x: 0, y: 0 }, scale(shove, 0.5));
              activeVelocities.set(other.id, newVelB);
            }
          } else if (moving) {
            const immunityKey = `${clone.id}|${other.id}`;
            if (collisionDamageImmunities.has(immunityKey)) {
              continue;
            }
            const blockKey = `${clone.id}->${other.id}`;
            if (collisionDamageMemory.has(blockKey)) {
              continue;
            }
            const hittingAttacker = other.id === attacker.id;
            if (!hittingAttacker && !damagedUnits.has(other.id)) {
              other.hp = Math.max(0, other.hp - clone.def.collideDamage);
              if (other.hp === 0) {
                other.alive = false;
                activeVelocities.delete(other.id);
              }
              damagedUnits.add(other.id);
            }
            if (!otherImmovable) {
              const knockScale = clone.def.knockback * (1 - other.def.resistance);
              const targetVel = add(activeVelocities.get(other.id) ?? { x: 0, y: 0 }, scale(dir, knockScale));
              activeVelocities.set(other.id, targetVel);
            }
            const recoilVec = add(activeVelocities.get(clone.id) ?? { x: 0, y: 0 }, scale(dir, -clone.def.recoil));
            activeVelocities.set(clone.id, recoilVec);
            collisionDamageMemory.add(`${other.id}->${clone.id}`);
            collisionDamageImmunities.add(`${other.id}|${clone.id}`);
            if (hittingAttacker) {
              collisionDamageImmunities.add(`${clone.id}|${other.id}`);
            }
          }
        }
      }

      for (const wall of map.walls) {
        for (const clone of clones) {
          const currentVel = activeVelocities.get(clone.id);
          if (!currentVel) continue;
          if (this.pointInRect(clone.position, wall)) {
            const leftPen = Math.abs(clone.position.x - wall.x);
            const rightPen = Math.abs(clone.position.x - (wall.x + wall.width));
            const topPen = Math.abs(clone.position.y - wall.y);
            const bottomPen = Math.abs(clone.position.y - (wall.y + wall.height));
            const minPen = Math.min(leftPen, rightPen, topPen, bottomPen);
            // One impact per face hit. The notch where two walls meet is two
            // faces, whether the piece hits both in one step or one after the
            // other, so either way it counts the same.
            const sideFace = minPen === leftPen || minPen === rightPen;
            wallImpacts?.push({
              unitId: clone.id,
              intoFace: Math.abs(sideFace ? currentVel.x : currentVel.y),
              alongFace: Math.abs(sideFace ? currentVel.y : currentVel.x),
            });
            if (minPen === leftPen) {
              clone.position.x = wall.x - clone.def.radius;
              currentVel.x = -currentVel.x * GAME_CONSTANTS.wallBounce;
            } else if (minPen === rightPen) {
              clone.position.x = wall.x + wall.width + clone.def.radius;
              currentVel.x = -currentVel.x * GAME_CONSTANTS.wallBounce;
            } else if (minPen === topPen) {
              clone.position.y = wall.y - clone.def.radius;
              currentVel.y = -currentVel.y * GAME_CONSTANTS.wallBounce;
            } else {
              clone.position.y = wall.y + wall.height + clone.def.radius;
              currentVel.y = -currentVel.y * GAME_CONSTANTS.wallBounce;
            }
          }
        }
      }

      // Pieces pushing on one another can shove one past the edge of the
      // board, even one at rest, which the bounce above leaves alone. The edge
      // is the table's frame, as solid as a wall: the piece goes back against
      // it. One left past the edge used to count as off the board when the
      // shot ended, and died at full health.
      for (const clone of clones) {
        if (!clone.alive) continue;
        const { radius } = clone.def;
        clone.position.x = Math.min(Math.max(clone.position.x, radius), map.width - radius);
        clone.position.y = Math.min(Math.max(clone.position.y, radius), map.height - radius);
      }

      checkZoneContacts();

      for (const [id, vel] of Array.from(activeVelocities.entries())) {
        const slowed = scale(vel, GAME_CONSTANTS.friction);
        if (length(slowed) < GAME_CONSTANTS.minVelocity) {
          activeVelocities.delete(id);
        } else {
          activeVelocities.set(id, slowed);
        }
      }

      frameList.push(this.createFrameSnapshot(clones, projectiles, zoneClones));
      if (activeVelocities.size === 0 && projectiles.length === 0) {
        break;
      }
    }

    checkZoneContacts();

    const deaths: string[] = [];
    for (const clone of clones) {
      const startedAlive = aliveAtStart.has(clone.id);
      let dead = !clone.alive;
      if (!dead && clone.hp <= 0) {
        clone.alive = false;
        activeVelocities.delete(clone.id);
        dead = true;
      }
      if (!dead && this.isInHazard(clone.position)) {
        clone.alive = false;
        activeVelocities.delete(clone.id);
        dead = true;
      }
      if (dead && startedAlive) {
        deaths.push(clone.id);
      }
    }

    for (const clone of clones) {
      clone.velocity = { x: 0, y: 0 };
    }

    frameList.push(this.createFrameSnapshot(clones, projectiles, zoneClones));

    return {
      frames: frameList,
      finalUnits: this.cloneFinalUnits(clones),
      deaths,
      zonesToAdd: newZones,
      inflictedStatuses: Array.from(inflictedStatuses.values()),
    };
  }

  private cloneFinalUnits(clones: UnitClone[]): UnitState[] {
    return clones.map((clone) => ({
      id: clone.id,
      def: clone.def,
      team: clone.team,
      hp: Math.max(0, Math.round(clone.hp)),
      position: { ...clone.position },
      velocity: { ...clone.velocity },
      alive: clone.alive && clone.hp > 0,
    }));
  }

  private createFrameSnapshot(
    clones: UnitClone[],
    projectiles: ProjectileState[],
    zones: ZoneClone[],
  ): SimulationFrame {
    const units = clones.map((clone) => ({
      id: clone.id,
      x: clone.position.x,
      y: clone.position.y,
      hp: Math.max(0, clone.hp),
      alive: clone.alive && clone.hp > 0,
    }));
    const projectileFrames: SimulationFrameProjectile[] = projectiles.map((projectile) => ({
      id: projectile.id,
      x: projectile.position.x,
      y: projectile.position.y,
      radius: projectile.radius,
      color: projectile.color,
      ownerTeam: projectile.ownerTeam,
    }));
    const zoneFrames: SimulationFrameZone[] = zones.map((zone) => this.zoneToFrame(zone));
    return { units, projectiles: projectileFrames, zones: zoneFrames };
  }

  private refreshPersistentZoneVisuals(): void {
    this.state.activeZones = this.state.zones.map((zone) => this.zoneToFrame(zone));
  }

  private zoneToFrame(zone: ZoneState): SimulationFrameZone {
    const intensityBase = zone.maxTurns > 0 ? zone.remainingTurns / zone.maxTurns : 0;
    const strength = Math.max(0.2, Math.min(1, intensityBase));
    return {
      id: zone.id,
      x: zone.center.x,
      y: zone.center.y,
      radius: zone.radius,
      strength,
      color: zone.color,
      ownerTeam: zone.ownerTeam,
    };
  }

  private addZones(zones: ZoneState[]): void {
    if (!zones.length) return;
    this.state.zones.push(
      ...zones.map((zone) => structuredClone(zone))
    );
    this.refreshPersistentZoneVisuals();
  }

  private createStatusEffect(unitId: string, duration: number, damage: number): StatusEffect {
    return {
      unitId,
      remainingTurns: duration,
      damagePerTurn: damage,
      expiresTurn: this.turnCounter + duration * 2,
    };
  }

  private ensureStatusMetadata(effect: StatusEffect): void {
    if (!Number.isFinite(effect.expiresTurn)) {
      effect.expiresTurn = this.turnCounter + Math.max(effect.remainingTurns, 0) * 2;
    }
    if (effect.remainingTurns < 0) {
      effect.remainingTurns = 0;
    }
  }

  private isStatusActive(effect: StatusEffect): boolean {
    this.ensureStatusMetadata(effect);
    return effect.remainingTurns > 0 || this.turnCounter < effect.expiresTurn;
  }

  private applyStatusInflictions(effects: StatusEffect[]): void {
    if (!effects.length) return;
    for (const effect of effects) {
      this.ensureStatusMetadata(effect);
      const unit = this.state.units.find((u) => u.id === effect.unitId && u.alive);
      if (!unit) continue;
      const existing = this.state.statuses.find((status) => status.unitId === effect.unitId);
      if (existing) {
        this.ensureStatusMetadata(existing);
        existing.remainingTurns = Math.max(existing.remainingTurns, effect.remainingTurns);
        existing.damagePerTurn = Math.max(existing.damagePerTurn, effect.damagePerTurn);
        existing.expiresTurn = Math.max(existing.expiresTurn, effect.expiresTurn);
      } else {
        this.state.statuses.push({ ...effect });
      }
    }
  }

  private applyTurnStartEffects(team: TeamId): TeamId | 'draw' | null {
    if (this.state.statuses.length === 0) return null;
    const remaining: StatusEffect[] = [];
    const deaths: string[] = [];
    for (const effect of this.state.statuses) {
      this.ensureStatusMetadata(effect);
      const unit = this.state.units.find((u) => u.id === effect.unitId && u.alive);
      if (!unit) continue;
      if (this.turnCounter > effect.expiresTurn) {
        const renewed = this.findZoneRenewalForUnit(unit);
        if (renewed) {
          remaining.push(renewed);
        }
        continue;
      }
      const isUnitTurn = unit.team === team;
      if (isUnitTurn && effect.remainingTurns > 0) {
        unit.hp = Math.max(0, unit.hp - effect.damagePerTurn);
        effect.remainingTurns -= 1;
        if (unit.hp <= 0) {
          unit.alive = false;
          deaths.push(unit.id);
        }
      }
      if (!unit.alive) {
        continue;
      }
      const stillBurning = effect.remainingTurns > 0;
      const awaitingExpiry = this.turnCounter < effect.expiresTurn;
      if (stillBurning || awaitingExpiry) {
        remaining.push(effect);
        continue;
      }
      const renewed = this.findZoneRenewalForUnit(unit);
      if (renewed) {
        remaining.push(renewed);
      }
    }
    this.state.statuses = remaining;
    if (deaths.length) {
      return this.registerDeaths(deaths);
    }
    return null;
  }

  private findZoneRenewalForUnit(unit: UnitState): StatusEffect | null {
    let bestZone: ZoneState | null = null;
    for (const zone of this.state.zones) {
      if (zone.ownerTeam === unit.team) continue;
      if (zone.remainingTurns <= 0) continue;
      const dist = distance(unit.position, zone.center);
      if (dist > zone.radius + unit.def.radius * 0.5) continue;
      if (!bestZone || zone.dotDamage > bestZone.dotDamage || (zone.dotDamage === bestZone.dotDamage && zone.dotDuration > bestZone.dotDuration)) {
        bestZone = zone;
      }
    }
    if (!bestZone) return null;
    return this.createStatusEffect(unit.id, bestZone.dotDuration, bestZone.dotDamage);
  }

  private reduceZoneDurationsAfterRound(): void {
    if (this.state.zones.length === 0) return;
    this.state.zones = this.state.zones
      .map((zone) => ({ ...zone, remainingTurns: zone.remainingTurns - 1 }))
      .filter((zone) => zone.remainingTurns > 0);
    this.refreshPersistentZoneVisuals();
  }

  private cleanupExpiredZones(): void {
    const before = this.state.zones.length;
    this.state.zones = this.state.zones.filter((zone) => zone.remainingTurns > 0);
    if (this.state.zones.length !== before) {
      this.refreshPersistentZoneVisuals();
    }
  }

  private pointInRect(point: Vector, rect: { x: number; y: number; width: number; height: number }): boolean {
    return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
  }

  private pointInsideCircleBounds(position: Vector, radius: number): boolean {
    const map = this.map;
    return (
      position.x >= radius &&
      position.x <= map.width - radius &&
      position.y >= radius &&
      position.y <= map.height - radius
    );
  }

  private isInHazard(position: Vector): boolean {
    return this.map.lakes.some((lake) => this.pointInRect(position, lake));
  }

  private createBotAction(unit: UnitState): DragAction {
    const enemies = this.state.units.filter((u) => u.team === PLAYER_TEAM && u.alive);
    const fallbackVector = clampMagnitude({ x: -unit.def.maxPower, y: 0 }, unit.def.maxPower);
    const fallback: DragAction = {
      unitId: unit.id,
      vector: fallbackVector,
      power: length(fallbackVector),
    };

    if (enemies.length === 0) {
      return fallback;
    }

    const baseline = this.snapshotUnits();
    // Without interior walls the straight line is the way, so paths are only
    // worked out on maps that have walls.
    const pathFields =
      this.map.walls.length > 0
        ? new Map(enemies.map((enemy) => [enemy.id, this.buildPathField(enemy.position)]))
        : null;
    const candidates = this.generateBotCandidates(unit, enemies);
    let bestAction: DragAction = fallback;
    let bestScore = -Infinity;

    for (const vector of candidates) {
      const power = length(vector);
      if (power < 1) continue;
      const action: DragAction = { unitId: unit.id, vector, power };
      const score = this.evaluateBotCandidate(unit, action, baseline, pathFields);
      if (score > bestScore) {
        bestScore = score;
        bestAction = action;
      }
    }

    return bestScore === -Infinity ? fallback : bestAction;
  }

  private generateBotCandidates(unit: UnitState, enemies: UnitState[]): Vector[] {
    const candidates: Vector[] = [];
    const seen = new Set<string>();
    const push = (vector: Vector) => {
      const clamped = clampMagnitude(vector, unit.def.maxPower);
      if (length(clamped) < 4) return;
      const key = `${Math.round(clamped.x)}:${Math.round(clamped.y)}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(clamped);
    };

    push({ x: -unit.def.maxPower, y: 0 });

    let nearest: UnitState | null = null;
    let nearestDist = Infinity;

    for (const enemy of enemies) {
      const diff = subtract(enemy.position, unit.position);
      const baseDist = length(diff);
      if (baseDist === 0) continue;
      if (baseDist < nearestDist) {
        nearestDist = baseDist;
        nearest = enemy;
      }
      const baseDir = normalize(diff);
      const stride = Math.max(baseDist, unit.def.maxPower * 0.75);
      push(scale(baseDir, stride));

      const offsets = [Math.PI / 10, -Math.PI / 10, Math.PI / 6, -Math.PI / 6];
      for (const angle of offsets) {
        const rotated = rotate(baseDir, angle);
        push(scale(rotated, stride));
      }

      if (this.map.lakes.length) {
        // The Rift's river is a hundred strips, and a blend toward each one
        // made a decision there take most of a second on a desktop.
        const lakeCenter = (lake: MapDefinition['lakes'][number]) => ({
          x: lake.x + lake.width / 2,
          y: lake.y + lake.height / 2,
        });
        const lakes =
          this.map.lakes.length <= BOT_LAKES_PER_ENEMY
            ? this.map.lakes
            : [...this.map.lakes]
                .sort((a, b) => distance(lakeCenter(a), enemy.position) - distance(lakeCenter(b), enemy.position))
                .slice(0, BOT_LAKES_PER_ENEMY);
        for (const lake of lakes) {
          const center = lakeCenter(lake);
          const towardHazard = normalize(subtract(center, enemy.position));
          if (length(towardHazard) === 0) continue;
          const blended = normalize(add(baseDir, towardHazard));
          if (length(blended) === 0) continue;
          push(scale(blended, Math.max(stride, unit.def.maxPower * 0.85)));
        }
      }
    }

    if (nearest) {
      const retreat = normalize(subtract(unit.position, nearest.position));
      if (length(retreat) > 0) {
        push(scale(retreat, unit.def.maxPower * 0.6));
      }
    }

    push({ x: -unit.def.maxPower * 0.6, y: unit.def.maxPower * 0.35 });
    push({ x: -unit.def.maxPower * 0.6, y: -unit.def.maxPower * 0.35 });

    return candidates;
  }

  private evaluateBotCandidate(
    unit: UnitState,
    action: DragAction,
    baseline: Map<string, UnitSnapshot>,
    pathFields: Map<string, PathField> | null,
  ): number {
    const savedProjectile = this.projectileCounter;
    const savedZone = this.zoneCounter;
    const wallImpacts: WallImpact[] = [];
    const result = this.simulateAction(action, wallImpacts);
    this.projectileCounter = savedProjectile;
    this.zoneCounter = savedZone;
    return this.scoreSimulation(unit, baseline, result, wallImpacts, pathFields);
  }

  private scoreSimulation(
    unit: UnitState,
    baseline: Map<string, UnitSnapshot>,
    result: SimulationResult,
    wallImpacts: WallImpact[],
    pathFields: Map<string, PathField> | null,
  ): number {
    const actingTeam = unit.team;
    let score = 0;
    // Whether the move hurts an enemy: a hit, a burn, or a fire zone on one.
    let productive = false;
    const finalLookup = new Map(result.finalUnits.map((entry) => [entry.id, entry]));
    const actorBefore = baseline.get(unit.id);
    const map = this.map;

    for (const [id, before] of baseline.entries()) {
      const after = finalLookup.get(id);
      if (!after) continue;
      const delta = before.hp - after.hp;
      if (before.team !== actingTeam) {
        if (delta > 0) {
          score += delta * 2.4;
          productive = true;
        }
        if (before.alive && !after.alive) {
          score += 500;
          productive = true;
        }
      } else {
        if (delta > 0) {
          score -= delta * 1.7;
        }
        if (before.alive && !after.alive) {
          score -= 650;
        }
      }
    }

    for (const status of result.inflictedStatuses) {
      const before = baseline.get(status.unitId);
      if (!before) continue;
      const projected = status.damagePerTurn * status.remainingTurns;
      if (before.team !== actingTeam) {
        score += projected * 1.2;
        productive = true;
      } else {
        score -= projected * 1.2;
      }
    }

    for (const zone of result.zonesToAdd) {
      let coverage = 0;
      for (const after of result.finalUnits) {
        if (!after.alive || after.team === actingTeam) continue;
        if (distance(after.position, zone.center) <= zone.radius + after.def.radius) {
          coverage += 1;
        }
      }
      if (coverage > 0) {
        score += coverage * zone.dotDamage * zone.dotDuration * 1.1;
        productive = true;
      }
    }

    const actorFinal = finalLookup.get(unit.id);
    if (actorBefore && actorFinal) {
      let beforeNearest = Infinity;
      let afterNearest = Infinity;
      let beforeSum = 0;
      let afterSum = 0;
      let tracked = 0;

      if (pathFields) {
        // Getting closer is measured along the way around the walls, to each
        // living enemy where it stood when the bot chose. In a straight line,
        // the near side of a wall the enemies stand behind counts as closer, so
        // the bot would slam into that wall turn after turn instead of going
        // around it.
        for (const field of pathFields.values()) {
          const beforeDist = this.pathDistance(field, actorBefore.position);
          const afterDist = this.pathDistance(field, actorFinal.position);
          if (!Number.isFinite(beforeDist) || !Number.isFinite(afterDist)) continue;
          tracked += 1;
          beforeNearest = Math.min(beforeNearest, beforeDist);
          afterNearest = Math.min(afterNearest, afterDist);
          beforeSum += beforeDist;
          afterSum += afterDist;
        }
      } else {
        for (const [id, before] of baseline.entries()) {
          if (before.team === actingTeam) continue;
          const enemyAfter = finalLookup.get(id);
          if (!enemyAfter) continue;
          tracked += 1;
          const beforeDist = distance(actorBefore.position, before.position);
          const afterDist = distance(actorFinal.position, enemyAfter.position);
          beforeNearest = Math.min(beforeNearest, beforeDist);
          afterNearest = Math.min(afterNearest, afterDist);
          beforeSum += beforeDist;
          afterSum += afterDist;
        }
      }

      if (tracked > 0) {
        if (beforeNearest !== Infinity && afterNearest !== Infinity) {
          score += (beforeNearest - afterNearest) * 1.1;
          const preferred = unit.def.maxPower * 1.5;
          if (afterNearest > preferred) {
            score -= (afterNearest - preferred) * 0.6;
          }
        }
        if (beforeSum > 0 && afterSum > 0) {
          const averageBefore = beforeSum / tracked;
          const averageAfter = afterSum / tracked;
          score += (averageBefore - averageAfter) * 0.5;
        }
      }
    }

    if (!actorFinal || !actorFinal.alive) {
      score -= 700;
    } else {
      const horizontalMargin = Math.min(
        actorFinal.position.x - actorFinal.def.radius,
        map.width - actorFinal.position.x - actorFinal.def.radius,
      );
      const verticalMargin = Math.min(
        actorFinal.position.y - actorFinal.def.radius,
        map.height - actorFinal.position.y - actorFinal.def.radius,
      );
      const minMargin = Math.min(horizontalMargin, verticalMargin);
      const safeMargin = actorFinal.def.radius * 0.75;
      if (minMargin < safeMargin) {
        score -= (safeMargin - minMargin) * 120;
      }
      if (minMargin < 0) {
        score -= Math.abs(minMargin) * 200;
      }
      if (!this.pointInsideCircleBounds(actorFinal.position, actorFinal.def.radius)) {
        score -= 500;
      }
      if (this.isInHazard(actorFinal.position)) {
        score -= 400;
      }

      let wallPressure = 0;
      for (const frame of result.frames) {
        const snapshot = frame.units.find((entry) => entry.id === unit.id);
        if (!snapshot) continue;
        const margin = Math.min(
          snapshot.x - unit.def.radius,
          map.width - snapshot.x - unit.def.radius,
          snapshot.y - unit.def.radius,
          map.height - snapshot.y - unit.def.radius,
        );
        const desired = unit.def.radius * 0.3;
        if (margin < desired) {
          wallPressure += desired - margin;
        }
      }
      if (wallPressure > 0) {
        score -= wallPressure * 45;
      }
    }

    // A move that only slams the piece into a wall is a wasted turn: count
    // the speed of each head-on hit against it. Glancing off one is fine.
    if (!productive) {
      let slam = 0;
      for (const impact of wallImpacts) {
        if (impact.unitId === unit.id && impact.intoFace >= impact.alongFace) {
          slam += impact.intoFace;
        }
      }
      score -= slam * 0.35;
    }

    for (const after of result.finalUnits) {
      if (after.team !== actingTeam || after.id === unit.id) continue;
      const before = baseline.get(after.id);
      if (!before) continue;
      if (after.hp < before.hp) {
        score -= (before.hp - after.hp) * 1.2;
      }
      if (before.alive && !after.alive) {
        score -= 400;
      }
    }

    return score;
  }

  /** The grid cells any interior wall overlaps, for the current map. */
  private getPathBlockedCells(columns: number, rows: number): Uint8Array {
    if (this.pathBlockedCells?.map === this.map) {
      return this.pathBlockedCells.cells;
    }
    const cells = new Uint8Array(columns * rows);
    for (const wall of this.map.walls) {
      // A right or bottom edge on a cell boundary doesn't reach into the next cell.
      const firstColumn = Math.max(0, Math.floor(wall.x / PATH_CELL));
      const lastColumn = Math.min(columns - 1, Math.ceil((wall.x + wall.width) / PATH_CELL) - 1);
      const firstRow = Math.max(0, Math.floor(wall.y / PATH_CELL));
      const lastRow = Math.min(rows - 1, Math.ceil((wall.y + wall.height) / PATH_CELL) - 1);
      for (let row = firstRow; row <= lastRow; row += 1) {
        for (let column = firstColumn; column <= lastColumn; column += 1) {
          cells[row * columns + column] = 1;
        }
      }
    }
    this.pathBlockedCells = { map: this.map, cells };
    return cells;
  }

  /**
   * Shortest distances to the target around the interior walls (Dijkstra over
   * the grid, in eight directions, never cutting a wall's corner). Lakes don't
   * block: going near one is a risk the score weighs, not a wall.
   */
  private buildPathField(target: Vector): PathField {
    const columns = Math.ceil(this.map.width / PATH_CELL);
    const rows = Math.ceil(this.map.height / PATH_CELL);
    const blocked = this.getPathBlockedCells(columns, rows);
    const distances = new Float64Array(columns * rows).fill(Infinity);
    // Binary min-heap of [distance, cell] pairs, flattened.
    const heap: number[] = [];
    const swap = (i: number, j: number) => {
      [heap[2 * i], heap[2 * j]] = [heap[2 * j], heap[2 * i]];
      [heap[2 * i + 1], heap[2 * j + 1]] = [heap[2 * j + 1], heap[2 * i + 1]];
    };
    const push = (dist: number, cell: number) => {
      heap.push(dist, cell);
      let i = heap.length / 2 - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (heap[2 * parent] <= heap[2 * i]) break;
        swap(i, parent);
        i = parent;
      }
    };
    const pop = (): [number, number] => {
      const top: [number, number] = [heap[0], heap[1]];
      const lastCell = heap.pop() as number;
      const lastDist = heap.pop() as number;
      if (heap.length > 0) {
        heap[0] = lastDist;
        heap[1] = lastCell;
        const count = heap.length / 2;
        let i = 0;
        for (;;) {
          const left = 2 * i + 1;
          const right = left + 1;
          let smallest = i;
          if (left < count && heap[2 * left] < heap[2 * smallest]) smallest = left;
          if (right < count && heap[2 * right] < heap[2 * smallest]) smallest = right;
          if (smallest === i) break;
          swap(i, smallest);
          i = smallest;
        }
      }
      return top;
    };
    const cellCenter = (cell: number): Vector => {
      const column = cell % columns;
      return { x: (column + 0.5) * PATH_CELL, y: ((cell - column) / columns + 0.5) * PATH_CELL };
    };
    const seed = (cell: number) => {
      const dist = distance(cellCenter(cell), target);
      if (dist < distances[cell]) {
        distances[cell] = dist;
        push(dist, cell);
      }
    };
    const targetColumn = Math.min(columns - 1, Math.max(0, Math.floor(target.x / PATH_CELL)));
    const targetRow = Math.min(rows - 1, Math.max(0, Math.floor(target.y / PATH_CELL)));
    const targetCell = targetRow * columns + targetColumn;
    if (!blocked[targetCell]) {
      seed(targetCell);
    } else {
      // A piece pressed against a wall can sit in a cell the wall overlaps.
      // Start from the open cells nearby that it can see: an open cell on the
      // far side of a thin wall would make everything past it look closer.
      const nearby: number[] = [];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const column = targetColumn + dc;
          const row = targetRow + dr;
          if (column < 0 || row < 0 || column >= columns || row >= rows) continue;
          const cell = row * columns + column;
          if (!blocked[cell]) nearby.push(cell);
        }
      }
      const visible = nearby.filter((cell) => this.isClearOfWalls(target, cellCenter(cell)));
      for (const cell of visible.length > 0 ? visible : nearby) {
        seed(cell);
      }
    }
    const diagonal = Math.SQRT2 * PATH_CELL;
    while (heap.length > 0) {
      const [dist, cell] = pop();
      if (dist > distances[cell]) continue;
      const column = cell % columns;
      const row = (cell - column) / columns;
      for (let dr = -1; dr <= 1; dr += 1) {
        for (let dc = -1; dc <= 1; dc += 1) {
          if (dr === 0 && dc === 0) continue;
          const nextColumn = column + dc;
          const nextRow = row + dr;
          if (nextColumn < 0 || nextRow < 0 || nextColumn >= columns || nextRow >= rows) continue;
          const next = nextRow * columns + nextColumn;
          if (blocked[next]) continue;
          if (dr !== 0 && dc !== 0 && (blocked[row * columns + nextColumn] || blocked[nextRow * columns + column])) {
            continue;
          }
          const nextDist = dist + (dr !== 0 && dc !== 0 ? diagonal : PATH_CELL);
          if (nextDist < distances[next]) {
            distances[next] = nextDist;
            push(nextDist, next);
          }
        }
      }
    }
    return { distances, columns, rows };
  }

  /** Distance from a point to the field's target, through the nearest open cell around the point. */
  private pathDistance(field: PathField, point: Vector): number {
    const { distances, columns, rows } = field;
    const column = Math.min(columns - 1, Math.max(0, Math.floor(point.x / PATH_CELL)));
    const row = Math.min(rows - 1, Math.max(0, Math.floor(point.y / PATH_CELL)));
    let best = Infinity;
    for (let dr = -1; dr <= 1; dr += 1) {
      for (let dc = -1; dc <= 1; dc += 1) {
        const nextColumn = column + dc;
        const nextRow = row + dr;
        if (nextColumn < 0 || nextRow < 0 || nextColumn >= columns || nextRow >= rows) continue;
        const toTarget = distances[nextRow * columns + nextColumn];
        if (!Number.isFinite(toTarget)) continue;
        const toCell = Math.hypot((nextColumn + 0.5) * PATH_CELL - point.x, (nextRow + 0.5) * PATH_CELL - point.y);
        best = Math.min(best, toTarget + toCell);
      }
    }
    return best;
  }

  /** Whether the straight line from a to b crosses no interior wall. */
  private isClearOfWalls(a: Vector, b: Vector): boolean {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const minX = Math.min(a.x, b.x);
    const maxX = Math.max(a.x, b.x);
    const minY = Math.min(a.y, b.y);
    const maxY = Math.max(a.y, b.y);
    for (const wall of this.map.walls) {
      const right = wall.x + wall.width;
      const bottom = wall.y + wall.height;
      if (wall.x > maxX || right < minX || wall.y > maxY || bottom < minY) continue;
      // Clip the line to the wall's rectangle one axis at a time: the line
      // misses the wall if nothing of it is left. Along an axis it doesn't
      // move on, the check above has already found it inside.
      let enter = 0;
      let exit = 1;
      if (dx !== 0) {
        const t1 = (wall.x - a.x) / dx;
        const t2 = (right - a.x) / dx;
        enter = Math.max(enter, Math.min(t1, t2));
        exit = Math.min(exit, Math.max(t1, t2));
      }
      if (dy !== 0) {
        const t1 = (wall.y - a.y) / dy;
        const t2 = (bottom - a.y) / dy;
        enter = Math.max(enter, Math.min(t1, t2));
        exit = Math.min(exit, Math.max(t1, t2));
      }
      if (enter <= exit) return false;
    }
    return true;
  }

  private snapshotUnits(): Map<string, UnitSnapshot> {
    const map = new Map<string, UnitSnapshot>();
    for (const unit of this.state.units) {
      map.set(unit.id, {
        hp: unit.hp,
        alive: unit.alive,
        team: unit.team,
        position: { ...unit.position },
      });
    }
    return map;
  }

  private emitState(): void {
    this.state.mode = this.mode;
    this.listeners.onState(this.getSnapshot());
  }

  private handleWin(winner: TeamId): void {
    this.state.phase = 'ended';
    this.state.winner = winner;
    this.emitState();
  }

  private handleDraw(): void {
    this.state.phase = 'ended';
    this.state.winner = 'draw';
    this.emitState();
  }

  private hasAliveUnits(team: TeamId): boolean {
    return this.state.units.some(
      (u) => u.team === team && u.alive && u.def.controllable !== false,
    );
  }

  private findNextAlive(team: TeamId): { unit: UnitState | null; index: number } {
    const order = this.state.orders[team];
    const { queue } = order;
    for (let offset = 0; offset < queue.length; offset += 1) {
      const index = (order.nextIndex + offset) % queue.length;
      const unitId = queue[index];
      const unit = this.state.units.find((u) => u.id === unitId && u.alive);
      if (unit) {
        return { unit, index };
      }
    }
    return { unit: null, index: order.nextIndex };
  }

  private createInitialState(): GameState {
    const units: UnitState[] = [];
    const map = this.map;

    const createUnit = (
      def: UnitDefinition,
      team: TeamId,
      position: Vector,
      suffix: string | number,
    ): UnitState => ({
      id: `${def.id}-${team}-${suffix}`,
      def,
      team,
      hp: def.maxHp,
      position: { ...position },
      velocity: { x: 0, y: 0 },
      alive: true,
    });

    const playerLoadout = map.teamLoadouts?.[PLAYER_TEAM] ?? this.loadout;
    const botLoadout = map.teamLoadouts?.[BOT_TEAM] ?? this.loadout;
    const maxSlots = Math.max(playerLoadout.length, botLoadout.length);

    for (let index = 0; index < maxSlots; index += 1) {
      if (index < playerLoadout.length) {
        const unitId = playerLoadout[index];
        const def = getUnitDefinition(unitId);
        const spawn = this.ensureSafeSpawn(map.playerSpawns[index % map.playerSpawns.length], def.radius);
        units.push(createUnit(def, PLAYER_TEAM, spawn, index));
      }
      if (index < botLoadout.length) {
        const unitId = botLoadout[index];
        const def = getUnitDefinition(unitId);
        const spawn = this.ensureSafeSpawn(map.botSpawns[index % map.botSpawns.length], def.radius);
        units.push(createUnit(def, BOT_TEAM, spawn, index));
      }
    }

    map.vipUnits?.forEach((vip, index) => {
      const def = getUnitDefinition(vip.unitId ?? 'vip');
      const spawn = this.ensureSafeSpawn(vip.position, def.radius);
      units.push(createUnit(def, vip.team, spawn, `vip-${index}`));
    });

    const orderPlayer = this.createOrder(units, PLAYER_TEAM);
    const orderBot = this.createOrder(units, BOT_TEAM);

    const state: GameState = {
      units,
      graves: [],
      activeTeam: PLAYER_TEAM,
      round: 1,
      phase: 'aim',
      winner: null,
      orders: {
        0: orderPlayer,
        1: orderBot,
      },
      zones: [],
      statuses: [],
      activeProjectiles: [],
      activeZones: [],
      mapId: map.id,
      mode: this.mode,
    };

    return state;
  }

  private createOrder(units: UnitState[], team: TeamId): TurnOrderState {
    const teamUnits = units.filter((u) => u.team === team && u.def.controllable !== false);
    const queue = teamUnits
      .slice()
      .sort((a, b) => {
        if (a.position.y === b.position.y) {
          return a.position.x - b.position.x;
        }
        return a.position.y - b.position.y;
      })
      .map((unit) => unit.id);
    return { queue, nextIndex: 0 };
  }

  private ensureSafeSpawn(base: Vector, radius: number): Vector {
    const candidate: Vector = { x: base.x, y: base.y };
    const hazards = [...this.map.lakes, ...this.map.walls];
    const margin = 4;
    const clampWithinBounds = () => {
      candidate.x = Math.min(this.map.width - radius - margin, Math.max(radius + margin, candidate.x));
      candidate.y = Math.min(this.map.height - radius - margin, Math.max(radius + margin, candidate.y));
    };

    clampWithinBounds();
    for (let iter = 0; iter < 8; iter += 1) {
      let adjusted = false;
      for (const hazard of hazards) {
        const left = hazard.x - radius - margin;
        const right = hazard.x + hazard.width + radius + margin;
        const top = hazard.y - radius - margin;
        const bottom = hazard.y + hazard.height + radius + margin;
        if (candidate.x > left && candidate.x < right && candidate.y > top && candidate.y < bottom) {
          const distances = [
            { side: 'left' as const, value: candidate.x - left },
            { side: 'right' as const, value: right - candidate.x },
            { side: 'top' as const, value: candidate.y - top },
            { side: 'bottom' as const, value: bottom - candidate.y },
          ];
          const nearest = distances.reduce((min, current) => (current.value < min.value ? current : min), distances[0]);
          switch (nearest.side) {
            case 'left':
              candidate.x = left - margin;
              break;
            case 'right':
              candidate.x = right + margin;
              break;
            case 'top':
              candidate.y = top - margin;
              break;
            case 'bottom':
              candidate.y = bottom + margin;
              break;
          }
          adjusted = true;
        }
      }
      clampWithinBounds();
      if (!adjusted) {
        break;
      }
    }
    return candidate;
  }
}
