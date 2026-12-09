import { GAME_CONSTANTS, HP_BAR_HEIGHT } from './config';
import { normalize, scale } from './math';
import {
  TABLETOP,
  TEAM_CHALK,
  TEAM_COLORS,
  TOKEN_RADIUS,
  paintBurnBadge,
  paintDart,
  paintFallenToken,
  paintToken,
} from './tabletop';
import type {
  GameState,
  GraveMarker,
  MapDefinition,
  Rect,
  SimulationFrameProjectile,
  UnitState,
  Vector,
  TeamId,
} from './types';

const BASE_UNIT_ID = 'base';

const FOG_MAP_ID = 'the-rift-fog';
const FOG_MINION_REVEAL_RADIUS = 110;
const FOG_BASE_REVEAL_RADIUS = 300;
const FOG_PROJECTILE_REVEAL_RADIUS = 60;
const FOG_IGNITE_REVEAL_RADIUS = 60;
const FOG_OVERLAY_ALPHA = 0.7;
const FOG_REVEAL_INNER_RATIO = 0.35;
const FOG_REVEAL_MID_RATIO = 0.7;
const FOG_ENEMY_BASE_ALPHA = 0.65;
const FOG_FRIENDLY_GRAVE_ALPHA = 0.55;

interface FogReveal {
  x: number;
  y: number;
  radius: number;
}

interface FogState {
  friendlyTeam: TeamId;
  reveals: FogReveal[];
}

interface RenderOptions {
  dragOrigin?: Vector | null;
  dragCurrent?: Vector | null;
  showLoupe?: boolean;
  // Direct aim: draw the predicted landing straight from the launch power
  // (no slingshot aim curve) so the dot lands exactly under the pointer.
  skipAimCurve?: boolean;
  // Chalked on the board in place of the round, such as why an online match
  // stopped.
  statusNotice?: string | null;
}

const LOUPE_CSS_RADIUS = 58;
const LOUPE_ZOOM = 2.2;

/** The static parts of a map's table, traced once per map. */
interface BoardGeometry {
  map: MapDefinition;
  lakes: Path2D;
  walls: Path2D;
  wallGrain: Path2D;
}

/** The "~" marks across a map's water, laid out level for one board orientation. */
interface LakeWaves {
  map: MapDefinition;
  rotated: boolean;
  /** Two sets, stroked fainter and clearer, so the waves don't all look alike. */
  faint: Path2D;
  clear: Path2D;
}

/** A piece drawn this frame, and how. */
interface ShownUnit {
  unit: UnitState;
  alpha: number;
  highlight: boolean;
}

/** Where a projectile was first and last seen, to point its dart and draw its trail. */
interface ProjectileTrail {
  spawn: Vector;
  last: Vector;
  dir: Vector | null;
}

/** A projectile that moves further than this between two frames is a new one. */
const PROJECTILE_TRAIL_RESET_DISTANCE = 160;

/** Caveat is the chalk handwriting the board's status line is written in. */
const STATUS_FONT_FAMILY = "Caveat, 'Comic Sans MS', 'Chalkboard SE', cursive";

export class Renderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private map: MapDefinition;
  private dpr = window.devicePixelRatio || 1;
  private baseScale = 1;
  private zoom = 1;
  private offset: Vector = { x: 0, y: 0 };
  private readonly minZoom = 1;
  private readonly maxZoom = 2.5;
  private resizeObserver: ResizeObserver | null = null;
  private pendingResizeFrame: number | null = null;
  private lastState: GameState | null = null;
  private lastOptions: RenderOptions | null = null;
  private isRendering = false;
  private needsRerender = false;
  private perspectiveTeam: TeamId = 0;
  private boardRotated = false;
  private widthOverride: number | null = null;
  private fogState: FogState | null = null;
  private fogCanvas: HTMLCanvasElement | null = null;
  private fogCtx: CanvasRenderingContext2D | null = null;
  private loupeTip: Vector | null = null;
  private loupeCanvas: HTMLCanvasElement | null = null;
  private loupeCtx: CanvasRenderingContext2D | null = null;
  private feltPattern: CanvasPattern | null | undefined;
  private boardCanvas: HTMLCanvasElement | null = null;
  private boardCtx: CanvasRenderingContext2D | null = null;
  private boardKey = '';
  private boardGeometry: BoardGeometry | null = null;
  private lakeWaves: LakeWaves | null = null;
  private projectileTrails = new Map<string, ProjectileTrail>();

  constructor(canvas: HTMLCanvasElement, map: MapDefinition) {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas context not available');
    }
    this.canvas = canvas;
    this.ctx = ctx;
    this.map = map;
    this.resetCamera();
    this.updateCanvasSize();
    window.addEventListener('resize', () => this.handleResize());
    this.observeParent();
    this.loadBoardFonts();
  }

  /**
   * Canvas text does not wait for web fonts: ask for the status font up front
   * and draw again once it has arrived, so the status line is not left in the
   * fallback face.
   */
  private loadBoardFonts(): void {
    if (typeof document === 'undefined' || !('fonts' in document)) {
      return;
    }
    document.fonts.load(`700 38px ${STATUS_FONT_FAMILY}`).then(
      () => this.rerender(),
      () => undefined
    );
  }

  setMap(map: MapDefinition): void {
    this.map = map;
    this.projectileTrails.clear();
    this.resetCamera();
    this.updateCanvasSize();
    this.observeParent();
    this.resetFogCanvas();
  }

  setPerspectiveTeam(team: TeamId): void {
    if (this.perspectiveTeam === team) {
      return;
    }
    this.perspectiveTeam = team;
    if (this.lastState) {
      this.rerender();
    }
  }

  private handleResize(): void {
    if (this.pendingResizeFrame !== null) {
      window.cancelAnimationFrame(this.pendingResizeFrame);
    }
    this.pendingResizeFrame = window.requestAnimationFrame(() => {
      this.pendingResizeFrame = null;
      this.updateCanvasSize();
    });
  }

  private updateCanvasSize(): void {
    const { width, height } = this.map;
    let resolvedWidth = width;
    if (this.widthOverride !== null && Number.isFinite(this.widthOverride) && this.widthOverride > 0) {
      // The board is CSS-rotated, so getBoundingClientRect() reports the rotated
      // bounding box. Use the caller-provided unrotated CSS width instead.
      resolvedWidth = this.widthOverride;
    } else {
      const parent = this.canvas.parentElement as HTMLElement | null;
      const parentRect = parent?.getBoundingClientRect();
      const measuredWidth = parentRect?.width;
      const fallbackWidth = parent?.clientWidth;
      const canvasRectWidth = this.canvas.getBoundingClientRect().width;
      const widthCandidates = [canvasRectWidth, measuredWidth, fallbackWidth, this.canvas.clientWidth, width];
      for (const candidate of widthCandidates) {
        if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
          resolvedWidth = candidate;
          break;
        }
      }
    }

    this.baseScale = resolvedWidth / width;
    const targetPixelWidth = Math.max(1, Math.round(width * this.baseScale * this.dpr));
    const targetPixelHeight = Math.max(1, Math.round(height * this.baseScale * this.dpr));
    this.canvas.width = targetPixelWidth;
    this.canvas.height = targetPixelHeight;
    this.offset = this.clampOffsetForZoom(this.offset, this.zoom);
    this.applyTransform();
    this.rerender();
  }

  private applyTransform(): void {
    const scale = this.baseScale * this.zoom;
    const pixelScale = scale * this.dpr;
    const translateX = -this.offset.x * pixelScale;
    const translateY = -this.offset.y * pixelScale;
    this.ctx.setTransform(pixelScale, 0, 0, pixelScale, translateX, translateY);
  }

  resetCamera(): void {
    this.zoom = 1;
    this.offset = this.clampOffsetForZoom({ x: 0, y: 0 }, this.zoom);
    this.applyTransform();
  }

  getZoom(): number {
    return this.zoom;
  }

  getZoomLimits(): { min: number; max: number } {
    return { min: this.minZoom, max: this.maxZoom };
  }

  getViewSize(): Vector {
    return { x: this.map.width / this.zoom, y: this.map.height / this.zoom };
  }

  getOffset(): Vector {
    return { ...this.offset };
  }

  setZoom(zoom: number, anchor?: Vector): void {
    const clamped = Math.min(this.maxZoom, Math.max(this.minZoom, zoom));
    const currentView = this.getViewSize();
    const focus = anchor ?? {
      x: this.offset.x + currentView.x / 2,
      y: this.offset.y + currentView.y / 2,
    };
    this.zoom = clamped;
    const nextView = this.getViewSize();
    const desiredOffset = {
      x: focus.x - nextView.x / 2,
      y: focus.y - nextView.y / 2,
    };
    this.offset = this.clampOffsetForZoom(desiredOffset, this.zoom);
    this.applyTransform();
  }

  panBy(delta: Vector): void {
    const desired = { x: this.offset.x + delta.x, y: this.offset.y + delta.y };
    this.offset = this.clampOffsetForZoom(desired, this.zoom);
    this.applyTransform();
  }

  refreshViewport(): void {
    this.updateCanvasSize();
  }

  /**
   * When the board is CSS-rotated (portrait fullscreen), getBoundingClientRect()
   * reports the rotated bounding box, which would mis-scale the canvas. Callers
   * pass the unrotated CSS width here so the backing store stays crisp. Pass null
   * to return to auto-measuring.
   */
  setWidthOverride(width: number | null): void {
    const next = width !== null && Number.isFinite(width) && width > 0 ? width : null;
    if (next === this.widthOverride) {
      return;
    }
    this.widthOverride = next;
    this.updateCanvasSize();
  }

  /**
   * Portrait fullscreen rotates the whole board -90deg with CSS (see
   * .board-stage--rotated in styles.css). While it is rotated, text, HP bars and
   * icons are drawn counter-rotated so they still read upright on the device.
   */
  setBoardRotated(rotated: boolean): void {
    if (this.boardRotated === rotated) {
      return;
    }
    this.boardRotated = rotated;
    this.rerender();
  }

  /**
   * Prepares the context for drawing something that must read upright on screen
   * (text, an HP bar, an icon) around `anchor`, and returns the anchor's position
   * in the coordinates to draw in. Callers wrap it in ctx.save() / ctx.restore().
   *
   * On the unrotated board nothing changes and the anchor is returned as is, so
   * that drawing stays exactly as it was. On the rotated board screen-up is world
   * +x and screen-right is world +y: the context is moved to the anchor and turned
   * a quarter turn clockwise, which undoes the board's rotation there, and the
   * anchor becomes (0, 0). Offsets "above" the anchor (negative y) then point up
   * on screen.
   */
  private enterUprightFrame(anchor: Vector): Vector {
    if (!this.boardRotated) {
      return anchor;
    }
    this.ctx.translate(anchor.x, anchor.y);
    this.ctx.rotate(Math.PI / 2);
    return { x: 0, y: 0 };
  }

  /**
   * The world offset that reads as `dx` right and `dy` down on screen, on the
   * rotated board too, so shadows always fall the same way for the player.
   */
  private screenOffset(dx: number, dy: number): Vector {
    return this.boardRotated ? { x: -dy, y: dx } : { x: dx, y: dy };
  }

  /** Table decorations are sized for an 800×450 map and grow with bigger maps. */
  private decorScale(): number {
    return Math.max(1, Math.min(this.map.width / 800, this.map.height / 450));
  }

  private observeParent(): void {
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const parent = this.canvas.parentElement;
    if (!parent) {
      return;
    }
    if (!this.resizeObserver) {
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
    } else {
      this.resizeObserver.disconnect();
    }
    this.resizeObserver.observe(parent);
  }

  private clampOffsetForZoom(offset: Vector, zoom: number): Vector {
    const viewWidth = this.map.width / zoom;
    const viewHeight = this.map.height / zoom;
    const extraWidth = Math.max(0, viewWidth - this.map.width);
    const extraHeight = Math.max(0, viewHeight - this.map.height);
    const minX = extraWidth > 0 ? -extraWidth / 2 : 0;
    const maxX = extraWidth > 0 ? extraWidth / 2 : Math.max(0, this.map.width - viewWidth);
    const minY = extraHeight > 0 ? -extraHeight / 2 : 0;
    const maxY = extraHeight > 0 ? extraHeight / 2 : Math.max(0, this.map.height - viewHeight);
    return {
      x: Math.min(Math.max(offset.x, minX), maxX),
      y: Math.min(Math.max(offset.y, minY), maxY),
    };
  }

  render(state: GameState, options: RenderOptions = {}): void {
    this.lastState = state;
    this.lastOptions = { ...options };
    if (this.isRendering) {
      this.needsRerender = true;
      return;
    }
    this.isRendering = true;
    this.needsRerender = false;
    this.loupeTip = null;
    try {
      this.fogState = this.shouldUseFog(state) ? this.buildFogState(state) : null;
      this.prepareFrame();
      this.drawBoard();
      this.drawZones(state);
      this.drawGraves(state.graves);
      const shown = this.drawUnits(state);
      this.drawProjectiles(state.activeProjectiles);
      if (this.fogState) {
        this.drawFogMask(this.fogState);
      }
      this.drawDragIndicator(state, options);
      this.drawStatus(options.statusNotice ?? this.composeStatus(state));
      // Over the status line and the aim line, so a piece's health always reads.
      this.drawUnitMarks(state, shown);
      if (options.showLoupe && this.loupeTip) {
        this.drawAimLoupe(this.loupeTip);
      }
    } finally {
      this.isRendering = false;
      if (this.needsRerender) {
        this.needsRerender = false;
        this.rerender();
      }
    }
  }

  private rerender(): void {
    if (!this.lastState) {
      return;
    }
    if (this.isRendering) {
      this.needsRerender = true;
      return;
    }
    this.needsRerender = false;
    const options = this.lastOptions ? { ...this.lastOptions } : {};
    this.render(this.lastState, options);
  }

  private prepareFrame(): void {
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.applyTransform();
  }

  /**
   * The table under the pieces (felt, its chessboard, water, walls and frame). It
   * looks the same from frame to frame, so it is drawn once into a canvas the
   * size of this one and copied in each frame: filling the felt's nap across
   * the whole board every frame was the slowest part of a frame on phones. It
   * is drawn again when the map, the board's turn, the canvas size or the
   * camera change.
   */
  private drawBoard(): void {
    const { canvas, ctx } = this;
    const scale = this.baseScale * this.zoom * this.dpr;
    const key = [this.map.id, this.boardRotated, canvas.width, canvas.height, scale, this.offset.x, this.offset.y].join();
    if (!this.boardCanvas) {
      this.boardCanvas = document.createElement('canvas');
      this.boardCtx = this.boardCanvas.getContext('2d');
    }
    const board = this.boardCanvas;
    const boardCtx = this.boardCtx;
    if (!boardCtx) {
      this.drawBoardLayers(ctx);
      return;
    }
    if (key !== this.boardKey) {
      // Resizing also clears it and resets its state.
      board.width = canvas.width;
      board.height = canvas.height;
      boardCtx.setTransform(scale, 0, 0, scale, -this.offset.x * scale, -this.offset.y * scale);
      this.drawBoardLayers(boardCtx);
      this.boardKey = key;
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(board, 0, 0);
    ctx.restore();
  }

  private drawBoardLayers(ctx: CanvasRenderingContext2D): void {
    this.drawArena(ctx);
    this.drawLakes(ctx);
    this.drawWalls(ctx);
    this.drawTableFrame(ctx);
  }

  /**
   * Felt with a fine nap, and a faint chessboard in it: twelve squares
   * across, as many down as fit square-ish, the dark ones a shade darker.
   */
  private drawArena(ctx: CanvasRenderingContext2D): void {
    const { width, height } = this.map;
    ctx.fillStyle = TABLETOP.felt;
    ctx.fillRect(0, 0, width, height);
    const nap = this.getFeltPattern(ctx);
    if (nap) {
      ctx.fillStyle = nap;
      ctx.fillRect(0, 0, width, height);
    }

    const cols = 12;
    const cellWidth = width / cols;
    const rows = Math.max(1, Math.round(height / cellWidth));
    const cellHeight = height / rows;
    ctx.save();
    ctx.fillStyle = '#000';
    ctx.globalAlpha = 0.1;
    ctx.beginPath();
    for (let row = 0; row < rows; row += 1) {
      for (let col = row % 2; col < cols; col += 2) {
        ctx.rect(col * cellWidth, row * cellHeight, cellWidth, cellHeight);
      }
    }
    ctx.fill();
    ctx.restore();
  }

  /**
   * A tile of felt nap. Drawn at four times the density and scaled back down
   * where the browser can, so the nap stays crisp on high-density screens.
   */
  private getFeltPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
    if (this.feltPattern !== undefined) {
      return this.feltPattern;
    }
    this.feltPattern = null;
    const canScale =
      typeof DOMMatrix === 'function' &&
      typeof CanvasPattern !== 'undefined' &&
      typeof CanvasPattern.prototype.setTransform === 'function';
    const density = canScale ? 4 : 1;
    const tile = document.createElement('canvas');
    tile.width = 7 * density;
    tile.height = 7 * density;
    const tileCtx = tile.getContext('2d');
    if (!tileCtx) {
      return null;
    }
    tileCtx.scale(density, density);
    tileCtx.fillStyle = TABLETOP.felt;
    tileCtx.fillRect(0, 0, 7, 7);
    tileCtx.fillStyle = TABLETOP.feltLight;
    tileCtx.beginPath();
    tileCtx.arc(1.6, 1.8, 0.8, 0, Math.PI * 2);
    tileCtx.fill();
    tileCtx.fillStyle = TABLETOP.feltDark;
    tileCtx.beginPath();
    tileCtx.arc(5, 5.2, 0.7, 0, Math.PI * 2);
    tileCtx.fill();
    const pattern = ctx.createPattern(tile, 'repeat');
    if (pattern && canScale) {
      pattern.setTransform(new DOMMatrix([1 / density, 0, 0, 1 / density, 0, 0]));
    }
    this.feltPattern = pattern;
    return pattern;
  }

  private getBoardGeometry(): BoardGeometry {
    if (this.boardGeometry && this.boardGeometry.map === this.map) {
      return this.boardGeometry;
    }
    const k = this.decorScale();
    const { lakes, walls } = this.map;
    const lakePath = new Path2D();
    lakes.forEach((lake, index) => {
      // Lakes built from strips (the Rift's river) are traced square, so the
      // strips join up into one body of water.
      const alone = isIsolatedRect(lake, index, lakes);
      traceRoundRect(lakePath, lake.x, lake.y, lake.width, lake.height, alone ? 10 * k : 0);
    });
    const wallPath = new Path2D();
    const grainPath = new Path2D();
    walls.forEach((wall, index) => {
      const alone = isIsolatedRect(wall, index, walls);
      traceRoundRect(wallPath, wall.x, wall.y, wall.width, wall.height, alone ? 4 * k : 0);
      traceWallGrain(grainPath, wall, index);
    });
    this.boardGeometry = {
      map: this.map,
      lakes: lakePath,
      walls: wallPath,
      wallGrain: grainPath,
    };
    return this.boardGeometry;
  }

  private getLakeWaves(): LakeWaves {
    if (this.lakeWaves && this.lakeWaves.map === this.map && this.lakeWaves.rotated === this.boardRotated) {
      return this.lakeWaves;
    }
    this.lakeWaves = {
      map: this.map,
      rotated: this.boardRotated,
      ...traceLakeWaves(this.map, this.boardRotated, this.decorScale()),
    };
    return this.lakeWaves;
  }

  /** Water with a dark rim and little waves. Lakes stay hazards exactly where they always were. */
  private drawLakes(ctx: CanvasRenderingContext2D): void {
    if (!this.map.lakes.length) {
      return;
    }
    const k = this.decorScale();
    const { lakes } = this.getBoardGeometry();
    ctx.save();
    const drop = this.screenOffset(4 * k, 4 * k);
    ctx.translate(drop.x, drop.y);
    ctx.globalAlpha = 0.25;
    ctx.fillStyle = '#000';
    ctx.fill(lakes);
    ctx.restore();

    ctx.save();
    // The rim is stroked twice as wide and then covered by the water, which keeps
    // only its outer half: one outline around lakes that touch each other.
    ctx.lineJoin = 'round';
    ctx.strokeStyle = TABLETOP.waterEdge;
    ctx.lineWidth = 5 * k;
    ctx.stroke(lakes);
    ctx.fillStyle = TABLETOP.water;
    ctx.fill(lakes);
    const waves = this.getLakeWaves();
    ctx.strokeStyle = TABLETOP.waterGlint;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = 0.3;
    ctx.lineWidth = 1.5 * k;
    ctx.stroke(waves.faint);
    ctx.globalAlpha = 0.48;
    ctx.lineWidth = 1.8 * k;
    ctx.stroke(waves.clear);
    ctx.restore();
  }

  /** Oak blocks with a shadow and grain. */
  private drawWalls(ctx: CanvasRenderingContext2D): void {
    if (!this.map.walls.length) {
      return;
    }
    const k = this.decorScale();
    const { walls, wallGrain } = this.getBoardGeometry();
    ctx.save();
    const drop = this.screenOffset(5 * k, 5 * k);
    ctx.translate(drop.x, drop.y);
    ctx.globalAlpha = 0.3;
    ctx.fillStyle = '#000';
    ctx.fill(walls);
    ctx.restore();

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = TABLETOP.oakEdge;
    ctx.lineWidth = 4 * k;
    ctx.stroke(walls);
    ctx.fillStyle = TABLETOP.oak;
    ctx.fill(walls);
    ctx.globalAlpha = 0.75;
    ctx.strokeStyle = TABLETOP.oakGrain;
    ctx.lineWidth = 1.2;
    ctx.lineCap = 'round';
    ctx.stroke(wallGrain);
    ctx.restore();
  }

  /**
   * The wooden frame round the table. Pieces may stand on its inner edge (they
   * can reach the map's edge), so it is drawn under them.
   */
  private drawTableFrame(ctx: CanvasRenderingContext2D): void {
    const { width, height } = this.map;
    const k = this.decorScale();
    const band = 10 * k;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    traceRoundRect(ctx, band, band, width - band * 2, height - band * 2, 8 * k);
    ctx.fillStyle = TABLETOP.frame;
    ctx.fill('evenodd');
    ctx.beginPath();
    traceRoundRect(ctx, band, band, width - band * 2, height - band * 2, 8 * k);
    ctx.strokeStyle = TABLETOP.frameLine;
    ctx.lineWidth = 2 * k;
    ctx.stroke();
    // A thin light inlay round the frame, as on a chessboard.
    ctx.beginPath();
    traceRoundRect(ctx, band * 0.42, band * 0.42, width - band * 0.84, height - band * 0.84, 6 * k);
    ctx.strokeStyle = TABLETOP.birch;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 0.9 * k;
    ctx.stroke();
    ctx.restore();
  }

  private shouldUseFog(state: GameState): boolean {
    return state.mapId === FOG_MAP_ID;
  }

  private resetFogCanvas(): void {
    this.fogCanvas = null;
    this.fogCtx = null;
  }

  private ensureFogContext(): CanvasRenderingContext2D {
    const width = Math.ceil(this.map.width);
    const height = Math.ceil(this.map.height);
    if (!this.fogCanvas) {
      this.fogCanvas = document.createElement('canvas');
      this.fogCanvas.width = width;
      this.fogCanvas.height = height;
    } else if (this.fogCanvas.width !== width || this.fogCanvas.height !== height) {
      this.fogCanvas.width = width;
      this.fogCanvas.height = height;
    }

    if (!this.fogCtx) {
      const ctx = this.fogCanvas.getContext('2d');
      if (!ctx) {
        throw new Error('Fog canvas context not available');
      }
      this.fogCtx = ctx;
    }

    return this.fogCtx;
  }

  private buildFogState(state: GameState): FogState {
    const friendlyTeam = this.perspectiveTeam;
    const reveals: FogReveal[] = [];
    const unitLookup = new Map(state.units.map((unit) => [unit.id, unit] as const));

    for (const unit of state.units) {
      if (!unit.alive || unit.team !== friendlyTeam) {
        continue;
      }
      const radius = unit.def.id === BASE_UNIT_ID ? FOG_BASE_REVEAL_RADIUS : FOG_MINION_REVEAL_RADIUS;
      reveals.push({ x: unit.position.x, y: unit.position.y, radius });
    }

    for (const projectile of state.activeProjectiles) {
      if (projectile.ownerTeam === friendlyTeam) {
        reveals.push({ x: projectile.x, y: projectile.y, radius: FOG_PROJECTILE_REVEAL_RADIUS });
      }
    }

    for (const zone of state.activeZones) {
      if (zone.ownerTeam === friendlyTeam) {
        reveals.push({ x: zone.x, y: zone.y, radius: zone.radius });
      }
    }

    for (const status of state.statuses) {
      const unit = unitLookup.get(status.unitId);
      if (!unit || !unit.alive) {
        continue;
      }
      reveals.push({ x: unit.position.x, y: unit.position.y, radius: FOG_IGNITE_REVEAL_RADIUS });
    }

    return { friendlyTeam, reveals };
  }

  private drawFogMask(fog: FogState): void {
    const fogCtx = this.ensureFogContext();
    const fogCanvas = this.fogCanvas!;
    fogCtx.save();
    fogCtx.setTransform(1, 0, 0, 1, 0, 0);
    fogCtx.clearRect(0, 0, fogCanvas.width, fogCanvas.height);
    fogCtx.fillStyle = `rgba(${TABLETOP.fog}, ${FOG_OVERLAY_ALPHA})`;
    fogCtx.fillRect(0, 0, this.map.width, this.map.height);
    fogCtx.globalCompositeOperation = 'destination-out';
    for (const reveal of fog.reveals) {
      this.carveFogReveal(fogCtx, reveal);
    }
    fogCtx.restore();
    this.ctx.drawImage(fogCanvas, 0, 0);
  }

  private carveFogReveal(ctx: CanvasRenderingContext2D, reveal: FogReveal): void {
    if (reveal.radius <= 0) {
      return;
    }
    const innerRadius = Math.max(1, reveal.radius * FOG_REVEAL_INNER_RATIO);
    const midRadius = Math.max(innerRadius, reveal.radius * FOG_REVEAL_MID_RATIO);
    const gradient = ctx.createRadialGradient(reveal.x, reveal.y, innerRadius, reveal.x, reveal.y, reveal.radius);
    const midStop = Math.min(1, midRadius / Math.max(reveal.radius, 1));
    gradient.addColorStop(0, 'rgba(0,0,0,0.9)');
    gradient.addColorStop(midStop, 'rgba(0,0,0,0.45)');
    gradient.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(reveal.x, reveal.y, reveal.radius, 0, Math.PI * 2);
    ctx.fill();
  }

  private isCircleVisible(center: Vector, radius: number): boolean {
    if (!this.fogState) {
      return true;
    }
    for (const reveal of this.fogState.reveals) {
      const dx = center.x - reveal.x;
      const dy = center.y - reveal.y;
      const limit = radius + reveal.radius;
      if (dx * dx + dy * dy <= limit * limit) {
        return true;
      }
    }
    return false;
  }

  /**
   * Burning patches: a wash of the owner's colour inside a ring chalked in it.
   * Every wash goes down before any ring, so a newer zone never paints over an
   * older zone's ring.
   */
  private drawZones(state: GameState): void {
    const { ctx } = this;
    const zones = state.activeZones.filter(
      (zone) =>
        !this.fogState ||
        zone.ownerTeam === this.fogState.friendlyTeam ||
        this.isCircleVisible({ x: zone.x, y: zone.y }, zone.radius * 0.6)
    );
    const strengthOf = (zone: (typeof zones)[number]) => Math.min(1, Math.max(0.35, zone.strength));
    ctx.save();
    for (const zone of zones) {
      const strength = strengthOf(zone);
      ctx.fillStyle = TEAM_COLORS[zone.ownerTeam] ?? TEAM_COLORS[0];
      ctx.globalAlpha = 0.2 * strength;
      ctx.beginPath();
      ctx.arc(zone.x, zone.y, zone.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 0.14 * strength;
      ctx.beginPath();
      ctx.arc(zone.x, zone.y, zone.radius * 0.63, 0, Math.PI * 2);
      ctx.fill();
    }

    // The ring is chalked in the owner's colour and stays clear at every
    // strength: a zone only hurts the owner's enemies, so whose it is must
    // read on its last turn too, when the wash has nearly faded. A dark edge
    // under the dashes keeps them clear on light oak and on blue water, and
    // they stay at least 1.5 CSS px wide however small the board is drawn.
    const width = Math.max(2.5, 1.5 / (this.baseScale * this.zoom));
    ctx.lineCap = 'round';
    ctx.setLineDash([width * 1.2, width * 2.8]);
    for (const zone of zones) {
      const alpha = 0.55 + 0.4 * strengthOf(zone);
      ctx.beginPath();
      ctx.arc(zone.x, zone.y, zone.radius, 0, Math.PI * 2);
      ctx.globalAlpha = 0.3 * alpha;
      ctx.strokeStyle = TABLETOP.hpTrack;
      ctx.lineWidth = width * 1.45;
      ctx.stroke();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = TEAM_CHALK[zone.ownerTeam] ?? TEAM_CHALK[0];
      ctx.lineWidth = width;
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Draws the pieces that can be seen and returns them, for drawUnitMarks(). */
  private drawUnits(state: GameState): ShownUnit[] {
    const highlightId = state.phase !== 'ended' ? this.getUpcomingUnitId(state, state.activeTeam) : null;
    const fog = this.fogState;
    const friendlyTeam = fog?.friendlyTeam ?? this.perspectiveTeam;
    const shown: ShownUnit[] = [];

    for (const unit of state.units) {
      if (!unit.alive) {
        continue;
      }

      const isFriendly = unit.team === friendlyTeam;
      const isBaseUnit = unit.def.id === BASE_UNIT_ID;
      const unitVisible = this.isCircleVisible(unit.position, unit.def.radius * 0.85);
      if (fog && !isFriendly && !unitVisible && !isBaseUnit) {
        continue;
      }

      const alpha = fog && !isFriendly && !unitVisible && isBaseUnit ? FOG_ENEMY_BASE_ALPHA : 1;
      const highlight = Boolean(
        highlightId &&
          unit.id === highlightId &&
          state.activeTeam === unit.team &&
          state.phase !== 'ended'
      );
      shown.push({ unit, alpha, highlight });
    }

    // A soft chalk halo under the piece that moves next, then every piece. The
    // marks go on top of them all later, so no piece hides another's health.
    for (const { unit, highlight } of shown) {
      if (highlight) {
        this.drawHighlightHalo(unit);
      }
    }
    for (const { unit, alpha } of shown) {
      this.drawToken(unit, alpha);
    }
    return shown;
  }

  /** The ring round the piece that moves next, HP bars and burn badges. */
  private drawUnitMarks(state: GameState, shown: ShownUnit[]): void {
    const { ctx } = this;
    const burningUnits = new Set(state.statuses.map((status) => status.unitId));
    for (const { unit, alpha, highlight } of shown) {
      ctx.save();
      if (alpha < 1) {
        ctx.globalAlpha *= alpha;
      }
      if (highlight) {
        this.drawHighlightRing(unit);
      }
      this.drawHpBar(unit);
      if (burningUnits.has(unit.id)) {
        this.drawBurnIcon(unit);
      }
      ctx.restore();
    }
  }

  /**
   * A unit's wooden token, kept upright on screen. An aimed emblem (no piece
   * has one now) turns to the enemy side: +x for team one and -x for team
   * two, in world terms.
   */
  private drawToken(unit: UnitState, alpha: number): void {
    const { ctx } = this;
    ctx.save();
    if (alpha < 1) {
      ctx.globalAlpha *= alpha;
    }
    const at = this.enterUprightFrame(unit.position);
    ctx.translate(at.x, at.y);
    const size = unit.def.radius / TOKEN_RADIUS;
    ctx.scale(size, size);
    const facing = unit.team === 0 ? 0 : Math.PI;
    const faceAngle = facing - (this.boardRotated ? Math.PI / 2 : 0);
    paintToken(ctx, unit.def.id, TEAM_COLORS[unit.team] ?? TEAM_COLORS[0], faceAngle);
    ctx.restore();
  }

  private drawHighlightHalo(unit: UnitState): void {
    const { ctx } = this;
    ctx.save();
    ctx.globalAlpha *= 0.14;
    ctx.fillStyle = TABLETOP.chalk;
    ctx.beginPath();
    ctx.arc(unit.position.x, unit.position.y, unit.def.radius + 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /** A dashed chalk circle round the piece that moves next. */
  private drawHighlightRing(unit: UnitState): void {
    const { ctx } = this;
    ctx.save();
    ctx.strokeStyle = TABLETOP.chalk;
    ctx.lineWidth = 2.4;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.arc(unit.position.x, unit.position.y, unit.def.radius + 8, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  /** Wooden darts, each pointing the way it flies, with a chalk trail behind. */
  private drawProjectiles(projectiles: SimulationFrameProjectile[]): void {
    const { ctx } = this;
    const fog = this.fogState;
    const friendlyTeam = fog?.friendlyTeam ?? this.perspectiveTeam;
    const live = new Set<string>();
    for (const projectile of projectiles) {
      live.add(projectile.id);
      const trail = this.trackProjectile(projectile);
      if (fog && projectile.ownerTeam !== friendlyTeam) {
        const visible = this.isCircleVisible({ x: projectile.x, y: projectile.y }, projectile.radius * 1.5);
        if (!visible) {
          // Its trail starts where it comes out of the fog, so it never points
          // back at a hidden shooter.
          trail.spawn = { x: projectile.x, y: projectile.y };
          continue;
        }
      }
      const dir = trail.dir ?? { x: projectile.ownerTeam === 0 ? 1 : -1, y: 0 };
      const dx = projectile.x - trail.spawn.x;
      const dy = projectile.y - trail.spawn.y;
      const travelled = Math.sqrt(dx * dx + dy * dy);
      const size = projectile.radius / 6;
      ctx.save();
      ctx.translate(projectile.x, projectile.y);
      ctx.rotate(Math.atan2(dir.y, dir.x));
      ctx.scale(size, size);
      paintDart(ctx, TEAM_COLORS[projectile.ownerTeam] ?? TEAM_COLORS[0], travelled / size);
      ctx.restore();
    }
    for (const id of Array.from(this.projectileTrails.keys())) {
      if (!live.has(id)) {
        this.projectileTrails.delete(id);
      }
    }
  }

  private trackProjectile(projectile: SimulationFrameProjectile): ProjectileTrail {
    const here = { x: projectile.x, y: projectile.y };
    const known = this.projectileTrails.get(projectile.id);
    if (known) {
      const dx = here.x - known.last.x;
      const dy = here.y - known.last.y;
      const step = Math.sqrt(dx * dx + dy * dy);
      if (step <= PROJECTILE_TRAIL_RESET_DISTANCE) {
        if (step > 1e-3) {
          known.dir = { x: dx / step, y: dy / step };
          known.last = here;
        }
        return known;
      }
    }
    const fresh: ProjectileTrail = { spawn: here, last: here, dir: null };
    this.projectileTrails.set(projectile.id, fresh);
    return fresh;
  }

  /** A slim bar above the piece, in its team's colour. */
  private drawHpBar(unit: UnitState): void {
    const { ctx } = this;
    const ratio = Math.max(0, Math.min(1, unit.hp / unit.def.maxHp));
    const radius = unit.def.radius;
    // As wide as the piece, so the bars of two pieces side by side never overlap.
    const width = radius * 2;
    ctx.save();
    const center = this.enterUprightFrame(unit.position);
    const x = center.x - radius;
    const y = center.y - radius - HP_BAR_HEIGHT - 5;
    ctx.beginPath();
    traceRoundRect(ctx, x, y, width, HP_BAR_HEIGHT, HP_BAR_HEIGHT / 2);
    const baseAlpha = ctx.globalAlpha;
    ctx.globalAlpha = baseAlpha * 0.78;
    ctx.fillStyle = TABLETOP.hpTrack;
    ctx.fill();
    ctx.globalAlpha = baseAlpha;
    ctx.save();
    ctx.clip();
    ctx.fillStyle = TEAM_COLORS[unit.team] ?? TEAM_COLORS[0];
    ctx.fillRect(x, y, width * ratio, HP_BAR_HEIGHT);
    ctx.restore();
    // A dark rim keeps the bar readable over water and apart from a
    // neighbour's when two pieces stand side by side.
    ctx.lineWidth = 1;
    ctx.strokeStyle = TABLETOP.hpTrack;
    ctx.stroke();
    ctx.restore();
  }

  /** A flame badge centred just above the HP bar. */
  private drawBurnIcon(unit: UnitState): void {
    const { ctx } = this;
    const radius = unit.def.radius;
    ctx.save();
    const center = this.enterUprightFrame(unit.position);
    // The bar's top edge sits radius + HP_BAR_HEIGHT + 5 above the centre; the
    // badge (radius 7) stands on it with a 1px gap.
    ctx.translate(center.x, center.y - radius - HP_BAR_HEIGHT - 5 - 8);
    paintBurnBadge(ctx);
    ctx.restore();
  }

  /** Fallen pieces lie tipped over where they fell. */
  private drawGraves(graves: GraveMarker[]): void {
    const { ctx } = this;
    const fog = this.fogState;
    const friendlyTeam = fog?.friendlyTeam ?? this.perspectiveTeam;
    for (const grave of graves) {
      const isFriendlyGrave = fog ? grave.team === friendlyTeam : false;
      const graveVisible = this.isCircleVisible(grave.position, 14);
      if (fog && !isFriendlyGrave && !graveVisible) {
        continue;
      }
      ctx.save();
      if (fog && isFriendlyGrave && !graveVisible) {
        ctx.globalAlpha *= FOG_FRIENDLY_GRAVE_ALPHA;
      }
      // Seen from the side, so keep it upright on the rotated board too.
      const anchor = this.enterUprightFrame(grave.position);
      ctx.translate(anchor.x, anchor.y);
      paintFallenToken(ctx, TEAM_COLORS[grave.team] ?? TEAM_COLORS[0]);
      ctx.restore();
    }
  }

  private drawDragIndicator(state: GameState, options: RenderOptions): void {
    const { dragOrigin, dragCurrent } = options;
    if (!dragOrigin || !dragCurrent) {
      return;
    }
    const nextId = this.getUpcomingUnitId(state, state.activeTeam);
    const activeUnit = nextId ? state.units.find((u) => u.id === nextId) : undefined;
    if (!activeUnit) return;

    const dragVector = { x: dragOrigin.x - dragCurrent.x, y: dragOrigin.y - dragCurrent.y };
    const dragDistance = Math.hypot(dragVector.x, dragVector.y);
    if (dragDistance < 0.5) return;

    const maxPower = activeUnit.def.maxPower;
    if (maxPower <= 0) return;

    const launchDir = normalize(dragVector);
    const basePower = Math.min(maxPower, dragDistance);
    const aimCurveExponent = activeUnit.def.aimCurveExponent ?? 1;
    const aimCurveSmoothing = Math.min(Math.max(activeUnit.def.aimCurveSmoothing ?? 0, 0), 0.5);
    const normalizedPower = basePower / maxPower;
    const curvedPower =
      aimCurveExponent === 1 ? normalizedPower : Math.pow(normalizedPower, Math.max(aimCurveExponent, 1e-3));
    const smoothingFactor = aimCurveSmoothing > 0 ? 1 : 0;
    const smoothedPower = curvedPower + smoothingFactor * (normalizedPower - curvedPower);
    // Direct aim bypasses the slingshot curve so the predicted landing equals
    // the raw launch power (and thus the pointer position).
    const clampedPower = options.skipAimCurve ? basePower : smoothedPower * maxPower;
    const projectileSpec = activeUnit.def.projectile;
    const movementDistance = Math.min(
      this.estimateUnitTravelDistance(clampedPower),
      this.computeBoundaryDistance(dragOrigin, launchDir, activeUnit.def.radius)
    );
    const movementEnd = addVectors(dragOrigin, scale(launchDir, movementDistance));
    const projectileDistance = projectileSpec
      ? Math.min(
        projectileSpec.maxDistance,
        this.computeBoundaryDistance(dragOrigin, launchDir, projectileSpec.radius)
      )
      : 0;
    const projectileEnd = projectileSpec
      ? addVectors(dragOrigin, scale(launchDir, projectileDistance))
      : null;
    const aimTip = movementEnd;
    this.loupeTip = aimTip;

    // Chalk on the felt: a faint dash for how far a shot reaches, a dotted line
    // from the piece's rim to where it stops, and an arrowhead past that.
    const { ctx } = this;
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.lineCap = 'round';
    ctx.strokeStyle = TABLETOP.chalk;
    ctx.fillStyle = TABLETOP.chalk;

    if (projectileEnd) {
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 8]);
      ctx.beginPath();
      ctx.moveTo(dragOrigin.x, dragOrigin.y);
      ctx.lineTo(projectileEnd.x, projectileEnd.y);
      ctx.stroke();
    }

    const rimGap = activeUnit.def.radius + 5;
    if (movementDistance > rimGap) {
      const lineStart = addVectors(dragOrigin, scale(launchDir, rimGap));
      ctx.globalAlpha = 1;
      ctx.lineWidth = 3.5;
      ctx.setLineDash([0.1, 9]);
      ctx.beginPath();
      ctx.moveTo(lineStart.x, lineStart.y);
      ctx.lineTo(movementEnd.x, movementEnd.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    const primaryTip = addVectors(aimTip, scale(launchDir, 14));
    this.drawArrowHead(primaryTip, launchDir, 14, TABLETOP.chalk);

    if (activeUnit.def.aoe) {
      const spec = activeUnit.def.aoe;
      const placementDistance = Math.min(spec.placementRange, clampedPower * spec.travelScale);
      const desired = addVectors(dragOrigin, scale(launchDir, placementDistance));
      const center = {
        x: Math.min(this.map.width - spec.radius, Math.max(spec.radius, desired.x)),
        y: Math.min(this.map.height - spec.radius, Math.max(spec.radius, desired.y)),
      };
      ctx.save();
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = TEAM_COLORS[state.activeTeam] ?? TEAM_COLORS[0];
      ctx.beginPath();
      ctx.arc(center.x, center.y, spec.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 6]);
      ctx.beginPath();
      ctx.arc(center.x, center.y, spec.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  // Public: how far the active unit would travel for a given launch power.
  estimateTravelDistance(power: number): number {
    return this.estimateUnitTravelDistance(power);
  }

  // Public: invert the travel model — the launch power needed to stop at a given
  // distance (used so a directly-aimed dot lands under the pointer). Monotonic,
  // so a short binary search suffices.
  powerForTravelDistance(distance: number, maxPower: number): number {
    if (distance <= 0 || maxPower <= 0) {
      return 0;
    }
    if (distance >= this.estimateUnitTravelDistance(maxPower)) {
      return maxPower;
    }
    let lo = 0;
    let hi = maxPower;
    for (let i = 0; i < 24; i += 1) {
      const mid = (lo + hi) / 2;
      if (this.estimateUnitTravelDistance(mid) < distance) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return (lo + hi) / 2;
  }

  private estimateUnitTravelDistance(power: number): number {
    if (power <= 0) {
      return 0;
    }
    const launchSpeed = power * GAME_CONSTANTS.dragPowerScale;
    if (launchSpeed < GAME_CONSTANTS.minVelocity) {
      return 0;
    }
    const damping = GAME_CONSTANTS.friction;
    if (damping <= 0 || damping >= 1) {
      return launchSpeed * GAME_CONSTANTS.timeStep;
    }
    const stopRatio = GAME_CONSTANTS.minVelocity / launchSpeed;
    const stepsToStop = Math.max(1, Math.ceil(Math.log(stopRatio) / Math.log(damping)));
    const geometricSum = (1 - Math.pow(damping, stepsToStop)) / (1 - damping);
    return launchSpeed * GAME_CONSTANTS.timeStep * geometricSum;
  }

  private computeBoundaryDistance(origin: Vector, direction: Vector, padding: number): number {
    const EPSILON = 1e-6;
    const minX = padding;
    const maxX = this.map.width - padding;
    const minY = padding;
    const maxY = this.map.height - padding;
    let tMin = 0;
    let tMax = Number.POSITIVE_INFINITY;

    if (Math.abs(direction.x) <= EPSILON) {
      if (origin.x < minX || origin.x > maxX) {
        return 0;
      }
    } else {
      const tx1 = (minX - origin.x) / direction.x;
      const tx2 = (maxX - origin.x) / direction.x;
      tMin = Math.max(tMin, Math.min(tx1, tx2));
      tMax = Math.min(tMax, Math.max(tx1, tx2));
    }

    if (Math.abs(direction.y) <= EPSILON) {
      if (origin.y < minY || origin.y > maxY) {
        return 0;
      }
    } else {
      const ty1 = (minY - origin.y) / direction.y;
      const ty2 = (maxY - origin.y) / direction.y;
      tMin = Math.max(tMin, Math.min(ty1, ty2));
      tMax = Math.min(tMax, Math.max(ty1, ty2));
    }

    if (!Number.isFinite(tMax) || tMax <= 0 || tMin > tMax) {
      return 0;
    }
    return Math.max(0, tMax);
  }

  private drawArrowHead(
    tip: Vector,
    direction: Vector,
    size: number,
    color: string,
    alpha = 1,
    shadowColor?: string,
    shadowBlur = 0
  ): void {
    const { ctx } = this;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(tip.x, tip.y);
    ctx.rotate(Math.atan2(direction.y, direction.x));
    ctx.shadowColor = shadowColor ?? 'transparent';
    ctx.shadowBlur = shadowBlur;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-size, size * 0.6);
    ctx.lineTo(-size, -size * 0.6);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  private ensureLoupeContext(size: number): CanvasRenderingContext2D {
    const dim = Math.max(1, Math.round(size));
    if (!this.loupeCanvas) {
      this.loupeCanvas = document.createElement('canvas');
    }
    if (this.loupeCanvas.width !== dim || this.loupeCanvas.height !== dim) {
      this.loupeCanvas.width = dim;
      this.loupeCanvas.height = dim;
      this.loupeCtx = null;
    }
    if (!this.loupeCtx) {
      const ctx = this.loupeCanvas.getContext('2d');
      if (!ctx) {
        throw new Error('Loupe canvas context not available');
      }
      this.loupeCtx = ctx;
    }
    return this.loupeCtx;
  }

  // Magnifying glass over the predicted landing spot. Drawn into the canvas
  // bitmap (so it rotates with the board) by sampling the already-rendered
  // pixels around the tip and re-drawing them enlarged inside a circular clip.
  private drawAimLoupe(worldTip: Vector): void {
    const pixelScale = this.baseScale * this.zoom * this.dpr;
    if (!Number.isFinite(pixelScale) || pixelScale <= 0) {
      return;
    }
    const tipX = (worldTip.x - this.offset.x) * pixelScale;
    const tipY = (worldTip.y - this.offset.y) * pixelScale;
    const destRadius = LOUPE_CSS_RADIUS * this.dpr;
    const srcRadius = destRadius / LOUPE_ZOOM;
    const srcSize = Math.max(1, Math.round(srcRadius * 2));

    // Snapshot the region around the tip BEFORE overpainting it, so the
    // self-overlapping source and destination don't corrupt each other.
    const loupeCanvas = this.loupeCanvas ?? (this.loupeCanvas = document.createElement('canvas'));
    const loupeCtx = this.ensureLoupeContext(srcSize);
    loupeCtx.setTransform(1, 0, 0, 1, 0, 0);
    loupeCtx.clearRect(0, 0, srcSize, srcSize);
    loupeCtx.drawImage(
      this.canvas,
      tipX - srcRadius,
      tipY - srcRadius,
      srcRadius * 2,
      srcRadius * 2,
      0,
      0,
      srcSize,
      srcSize
    );

    const { ctx } = this;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    // Magnified content, clipped to a circle at the tip.
    ctx.beginPath();
    ctx.arc(tipX, tipY, destRadius, 0, Math.PI * 2);
    ctx.closePath();
    ctx.save();
    ctx.clip();
    ctx.fillStyle = '#0a1223';
    ctx.fillRect(tipX - destRadius, tipY - destRadius, destRadius * 2, destRadius * 2);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      loupeCanvas,
      0,
      0,
      srcSize,
      srcSize,
      tipX - destRadius,
      tipY - destRadius,
      destRadius * 2,
      destRadius * 2
    );
    ctx.restore();

    // Ring around the loupe.
    ctx.lineWidth = 2.5 * this.dpr;
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.shadowColor = 'rgba(0,0,0,0.5)';
    ctx.shadowBlur = 6 * this.dpr;
    ctx.beginPath();
    ctx.arc(tipX, tipY, destRadius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Crosshair marking the exact landing point.
    const cross = 7 * this.dpr;
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.lineWidth = 1.4 * this.dpr;
    ctx.beginPath();
    ctx.moveTo(tipX - cross, tipY);
    ctx.lineTo(tipX + cross, tipY);
    ctx.moveTo(tipX, tipY - cross);
    ctx.lineTo(tipX, tipY + cross);
    ctx.stroke();

    ctx.restore();
  }

  private drawStatus(message: string): void {
    const { ctx } = this;
    const k = this.decorScale();
    ctx.save();
    ctx.font = `700 ${Math.round(38 * k)}px ${STATUS_FONT_FAMILY}`;
    ctx.fillStyle = TABLETOP.chalk;
    ctx.textAlign = 'center';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    // Chalked just inside the top edge of the board as the player sees it: the
    // world's top edge, or its right edge on the rotated board.
    const inset = 50 * k;
    const anchor = this.boardRotated
      ? { x: this.map.width - inset, y: this.map.height / 2 }
      : { x: this.map.width / 2, y: inset };
    const at = this.enterUprightFrame(anchor);
    ctx.fillText(message, at.x, at.y);
    ctx.restore();
  }

  private composeStatus(state: GameState): string {
    if (state.winner !== null) {
      if (state.winner === 0) return state.mode === 'bot' ? 'You win!' : 'Team One wins!';
      if (state.winner === 1) return state.mode === 'bot' ? 'Bot wins!' : 'Team Two wins!';
      return 'Draw';
    }
    if (state.phase === 'animating') return 'Resolving move…';
    if (state.mode === 'bot' && state.phase === 'bot-planning') return 'Bot is planning…';
    const teamLabel = state.activeTeam === 0 ? 'Team One' : 'Team Two';
    return `Round ${state.round}: ${teamLabel}`;
  }

  private getUpcomingUnitId(state: GameState, team: TeamId): string | null {
    const order = state.orders[team];
    if (!order) return null;
    for (let offset = 0; offset < order.queue.length; offset += 1) {
      const index = (order.nextIndex + offset) % order.queue.length;
      const unitId = order.queue[index];
      const unit = state.units.find((u) => u.id === unitId && u.alive);
      if (unit) {
        return unit.id;
      }
    }
    return null;
  }
}

function addVectors(a: Vector, b: Vector): Vector {
  return { x: a.x + b.x, y: a.y + b.y };
}

/** Adds a rounded-rectangle subpath, wound clockwise like rect(). */
function traceRoundRect(path: CanvasPath, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  if (radius <= 0) {
    path.rect(x, y, w, h);
    return;
  }
  path.moveTo(x + radius, y);
  path.arcTo(x + w, y, x + w, y + h, radius);
  path.arcTo(x + w, y + h, x, y + h, radius);
  path.arcTo(x, y + h, x, y, radius);
  path.arcTo(x, y, x + w, y, radius);
  path.closePath();
}

/** True when two rects touch or overlap. */
function rectsTouch(a: Rect, b: Rect): boolean {
  const slack = 1;
  return (
    a.x <= b.x + b.width + slack &&
    b.x <= a.x + a.width + slack &&
    a.y <= b.y + b.height + slack &&
    b.y <= a.y + a.height + slack
  );
}

/** True when no other rect in the list touches or overlaps this one. */
function isIsolatedRect(rect: Rect, index: number, all: Rect[]): boolean {
  return all.every((other, i) => i === index || !rectsTouch(rect, other));
}

/** The rects grouped into bodies: each rect with every rect it touches, directly or through others. */
function groupTouchingRects(rects: Rect[]): Rect[][] {
  const grouped = new Set<number>();
  const bodies: Rect[][] = [];
  rects.forEach((_, first) => {
    if (grouped.has(first)) {
      return;
    }
    grouped.add(first);
    const body: Rect[] = [];
    const queue = [first];
    while (queue.length) {
      const rect = rects[queue.pop() as number];
      body.push(rect);
      rects.forEach((other, index) => {
        if (!grouped.has(index) && rectsTouch(rect, other)) {
          grouped.add(index);
          queue.push(index);
        }
      });
    }
    bodies.push(body);
  });
  return bodies;
}

/** One drawing step of a wave, in wave units: x along the screen, y down it. */
interface WaveStep {
  op: 'M' | 'L' | 'Q' | 'C';
  pts: number[];
}

/** A wave drawn from (0, 0) on its waterline, with how far it reaches. */
interface WaveShape {
  steps: WaveStep[];
  length: number;
  up: number;
  below: number;
}

/** The screen box a wave covers: u across, v down. */
interface WaveBox {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

/** A wave with its place on the screen: it starts at box.u0 on the waterline v. */
interface FittedWave {
  shape: WaveShape;
  v: number;
  box: WaveBox;
}

/** A placed wave, with the path it is drawn into (faint or clear). */
interface PlacedWave extends FittedWave {
  path: Path2D;
}

/**
 * Stylized waves scattered sparsely over the water, laid out across the screen
 * so they stay level on the rotated board too: sharp crests leaning right
 * along a flat line, after the user's sketch. Each wave has its own size,
 * number of crests and spacing, and every one lies in the water well clear of
 * the shore: one that would come too close slides along its row or gets
 * smaller. A body of water the rows leave short still gets its share, spread
 * evenly over it, and a lake on its own always gets one.
 */
function traceLakeWaves(map: MapDefinition, rotated: boolean, k: number): { faint: Path2D; clear: Path2D } {
  const faint = new Path2D();
  const clear = new Path2D();
  const { lakes } = map;
  if (!lakes.length) {
    return { faint, clear };
  }
  // (u, v) run right and down the board as the player sees it.
  const wide = rotated ? map.height : map.width;
  const tall = rotated ? map.width : map.height;
  const toWorld = (u: number, v: number): Vector => (rotated ? { x: map.width - v, y: u } : { x: u, y: v });
  const inLake = (lake: Rect, p: Vector) =>
    p.x >= lake.x && p.x <= lake.x + lake.width && p.y >= lake.y && p.y <= lake.y + lake.height;
  // Walls are drawn over the water, so a wave keeps clear of them too.
  const nearWall = (wall: Rect, p: Vector) =>
    p.x >= wall.x - 3 * k &&
    p.x <= wall.x + wall.width + 3 * k &&
    p.y >= wall.y - 3 * k &&
    p.y <= wall.y + wall.height + 3 * k;
  // The lakes and walls that reach each band of the screen, so a point is only
  // tested against the few near it (the Rift's lakes are over a hundred strips).
  const band = 8 * k;
  const lakeBands: Rect[][] = [];
  const wallBands: Rect[][] = [];
  const file = (bands: Rect[][], rect: Rect, pad: number) => {
    const v0 = rotated ? map.width - rect.x - rect.width : rect.y;
    const v1 = v0 + (rotated ? rect.width : rect.height);
    // A unit of slack, so rounding never leaves a rect out of a band it reaches.
    const last = Math.floor((v1 + pad + 1) / band);
    for (let i = Math.max(0, Math.floor((v0 - pad - 1) / band)); i <= last; i += 1) {
      (bands[i] ??= []).push(rect);
    }
  };
  lakes.forEach((lake) => file(lakeBands, lake, 0));
  map.walls.forEach((wall) => file(wallBands, wall, 3 * k));
  const inWater = (u: number, v: number) => {
    const p = toWorld(u, v);
    const i = Math.floor(v / band);
    return (
      (lakeBands[i] ?? []).some((lake) => inLake(lake, p)) && !(wallBands[i] ?? []).some((wall) => nearWall(wall, p))
    );
  };
  // An integer generator rather than Math.sin, so every browser lays out the same waves.
  const random = seededRandom(`${map.id}|${rotated ? 'portrait' : 'landscape'}`);
  // How far every wave keeps from the shore, walls included.
  const margin = 10 * k;
  const probe = 2 * k;
  // The table frame covers the board's outer edge (see drawTableFrame): shore too.
  const frame = 11 * k;
  // Waves are drawn once all are placed, as evening them out below can move some.
  const placed: PlacedWave[] = [];

  // Sharp crests leaning right along a flat line, with a little drop at the end.
  const finWave = (crests: number, size: number): WaveShape => {
    let x = size * (0.6 + random() * 0.8);
    const steps: WaveStep[] = [
      { op: 'M', pts: [0, 0] },
      { op: 'L', pts: [x, 0] },
    ];
    let up = 0;
    let below = 0;
    for (let i = 0; i < crests; i += 1) {
      const h = size * (i === 0 ? 1 : 0.5 + random() * 0.35);
      const w = h * (1.6 + random() * 0.9);
      const flat = size * (0.3 + random() * 0.7);
      steps.push(
        // The back rises slowly, then steeply to the crest...
        { op: 'C', pts: [x + w * 0.5, 0, x + w * 0.85, -h * 0.35, x + w, -h] },
        // ...whose front drops straight back, a touch undercut.
        { op: 'Q', pts: [x + w + h * 0.08, -h * 0.5, x + w - h * 0.04, 0] },
        { op: 'L', pts: [x + w - h * 0.04 + flat, 0] },
      );
      up = Math.max(up, h);
      x += w - h * 0.04 + flat;
    }
    if (random() < 0.6) {
      const drop = size * 0.4;
      steps.push({ op: 'Q', pts: [x + drop * 0.8, 0, x + drop, drop * 0.6] });
      x += drop;
      below = drop * 0.6;
    }
    return { steps, length: x, up, below };
  };

  // How far the water runs left and right of u along the waterline v, up to
  // `reach`, with room for a wave reaching `up` above it and `below` under it.
  const openWater = (u: number, v: number, reach: number, up: number, below: number): [number, number] | null => {
    const top = v - up - margin;
    const bottom = v + below + margin;
    if (top < frame || bottom > tall - frame) {
      return null;
    }
    const open = (x: number) =>
      x >= frame &&
      x <= wide - frame &&
      inWater(x, top) &&
      inWater(x, (top + v) / 2) &&
      inWater(x, v) &&
      inWater(x, bottom);
    if (!open(u)) {
      return null;
    }
    let left = u;
    while (left - probe >= u - reach && open(left - probe)) {
      left -= probe;
    }
    let right = u;
    while (right + probe <= u + reach && open(right + probe)) {
      right += probe;
    }
    return [left, right];
  };

  const emit = (path: Path2D, shape: WaveShape, u0: number, v: number) => {
    for (const step of shape.steps) {
      const p: Vector[] = [];
      for (let i = 0; i < step.pts.length; i += 2) {
        p.push(toWorld(u0 + step.pts[i], v + step.pts[i + 1]));
      }
      if (step.op === 'M') {
        path.moveTo(p[0].x, p[0].y);
      } else if (step.op === 'L') {
        path.lineTo(p[0].x, p[0].y);
      } else if (step.op === 'Q') {
        path.quadraticCurveTo(p[0].x, p[0].y, p[1].x, p[1].y);
      } else {
        path.bezierCurveTo(p[0].x, p[0].y, p[1].x, p[1].y, p[2].x, p[2].y);
      }
    }
  };

  // A wave of about `size` centered on u along the waterline v, slid along it to
  // clear the shore or, failing that, made a single smaller crest. Null when
  // neither fits, or when it would lie behind the status text (see drawStatus):
  // that water stays plain.
  const fit = (u: number, v: number, size: number): FittedWave | null => {
    let shape = finWave(1 + Math.floor(random() * 3), size);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const water = openWater(u, v, shape.length + margin, shape.up, shape.below);
      if (water && water[1] - water[0] - 2 * margin >= shape.length) {
        const lo = water[0] + margin;
        const hi = water[1] - margin - shape.length;
        const u0 = Math.min(Math.max(u - shape.length / 2, lo), hi);
        const box = { u0, u1: u0 + shape.length, v0: v - shape.up, v1: v + shape.below };
        const behindStatus = box.v0 < 66 * k && box.u0 < wide / 2 + 170 * k && box.u1 > wide / 2 - 170 * k;
        return behindStatus ? null : { shape, v, box };
      }
      // No room here: try once more with a single, smaller crest.
      shape = finWave(1, size * 0.75);
    }
    return null;
  };
  const crowded = (box: WaveBox) =>
    placed.some(
      ({ box: other }) =>
        box.u0 < other.u1 + 10 * k &&
        other.u0 < box.u1 + 10 * k &&
        box.v0 < other.v1 + 8 * k &&
        other.v0 < box.v1 + 8 * k,
    );
  const commit = (wave: FittedWave) => {
    placed.push({ ...wave, path: random() < 0.5 ? faint : clear });
  };
  const place = (u: number, v: number, size: number) => {
    const wave = fit(u, v, size);
    if (wave && !crowded(wave.box)) {
      commit(wave);
    }
  };

  const stepAcross = 190 * k;
  const stepDown = 72 * k;
  let row = 0;
  for (let v = stepDown * 0.65; v < tall; v += stepDown, row += 1) {
    const shift = row % 2 === 0 ? 0 : stepAcross / 2;
    for (let u = shift; u < wide + stepAcross / 2; u += stepAcross) {
      const skip = random() < 0.25;
      const cu = u + (random() - 0.5) * stepAcross * 0.45;
      const cv = v + (random() - 0.5) * stepDown * 0.35;
      const size = (7 + random() * 4) * k;
      if (!skip) {
        place(cu, cv, size);
      }
    }
  }

  // Each body of water then gets the waves its size earns, as the rows place one
  // in about three cells out of four but can leave a body short: half a lake
  // can lie behind the status text, or the skips can bunch up.
  const cell = stepAcross * stepDown;
  // A wave a row above or below counts as nearer than one a row-step to the
  // side, so waves spread out across rather than stack.
  const across = stepAcross;
  const down = stepDown / 0.6;
  const center = (box: WaveBox) => ({ u: (box.u0 + box.u1) / 2, v: (box.v0 + box.v1) / 2 });
  // Water a wave may spread into: in a lake, clear of the walls and the frame,
  // and not behind the status text.
  const open = (u: number, v: number) =>
    u >= frame &&
    u <= wide - frame &&
    v >= frame &&
    v <= tall - frame &&
    inWater(u, v) &&
    !(v < 66 * k && Math.abs(u - wide / 2) < 170 * k);
  // How far the water runs from (u, v) in the direction (du, dv), up to
  // `limit`, in steps of two probes: close enough to weigh a spot.
  const reach = (u: number, v: number, du: number, dv: number, limit: number) => {
    const step = 2 * probe;
    let distance = 0;
    while (distance < limit && open(u + du * (distance + step), v + dv * (distance + step))) {
      distance += step;
    }
    return distance;
  };
  // How a wave sits between two shores, `a` and `b` away on either side of its
  // `extent`: where the water runs a cell (`scale`) or more, the wave keeps
  // about half its spacing from the shore, as if a wave lay twice as far off;
  // across narrower water, where waves go in single file, it only keeps to the
  // middle half of the room it has.
  const shoreRoom = (a: number, b: number, extent: number, scale: number) =>
    a + b + extent >= scale
      ? (2 * Math.min(a, b)) / scale
      : Math.min(1, (4 * Math.min(a, b)) / Math.max(a + b, probe));
  // How much room a wave has, in cells, up to one (beyond that every spot is as
  // good): how far it is from the nearest other wave, and from the shore.
  const room = (box: WaveBox) => {
    const c = center(box);
    let nearest = 1;
    for (const other of placed) {
      const o = center(other.box);
      const du = (c.u - o.u) / across;
      const dv = (c.v - o.v) / down;
      // sqrt rather than Math.hypot, which browsers may round differently.
      nearest = Math.min(nearest, Math.sqrt(du * du + dv * dv));
    }
    const left = reach(box.u0, c.v, -1, 0, across);
    const right = reach(box.u1, c.v, 1, 0, across);
    const up = reach(c.u, box.v0, 0, -1, down);
    const under = reach(c.u, box.v1, 0, 1, down);
    return Math.min(
      nearest,
      shoreRoom(left, right, box.u1 - box.u0, across),
      shoreRoom(up, under, box.v1 - box.v0, down),
    );
  };
  const unplace = (wave: PlacedWave) => {
    placed.splice(placed.indexOf(wave), 1);
  };
  for (const body of groupTouchingRects(lakes)) {
    // The body's water as the player sees it, less the shore under the frame.
    const areas = body
      .map((lake) => {
        const u0 = rotated ? lake.y : lake.x;
        const v0 = rotated ? map.width - lake.x - lake.width : lake.y;
        const u1 = u0 + (rotated ? lake.height : lake.width);
        const v1 = v0 + (rotated ? lake.width : lake.height);
        return {
          u0: Math.max(u0, frame),
          u1: Math.min(u1, wide - frame),
          v0: Math.max(v0, frame),
          v1: Math.min(v1, tall - frame),
        };
      })
      .filter((area) => area.u1 > area.u0 && area.v1 > area.v0);
    const sizeOf = (area: WaveBox) => (area.u1 - area.u0) * (area.v1 - area.v0);
    const water = areas.reduce((sum, area) => sum + sizeOf(area), 0);
    const target = Math.round((water / cell) * 0.75);
    const inBody = (box: WaveBox) => {
      const foot = toWorld((box.u0 + box.u1) / 2, box.v1);
      return body.some((lake) => inLake(lake, foot));
    };
    const own = placed.filter((wave) => inBody(wave.box));
    if (own.length >= target) {
      continue;
    }
    // A wave at a spot drawn evenly over the body's water: an area picked by
    // its size, then a spot in it.
    const drawWave = () => {
      let pick = random() * water;
      let area = areas[0];
      for (const candidate of areas) {
        area = candidate;
        pick -= sizeOf(candidate);
        if (pick < 0) {
          break;
        }
      }
      const u = area.u0 + random() * (area.u1 - area.u0);
      const v = area.v0 + random() * (area.v1 - area.v0);
      return fit(u, v, (7 + random() * 4) * k);
    };
    // The same wave moved a little, and maybe reshaped.
    const nudge = (wave: FittedWave) =>
      fit(
        center(wave.box).u + (random() - 0.5) * across * 0.5,
        wave.v + (random() - 0.5) * down * 0.5,
        (7 + random() * 4) * k,
      );
    // The roomiest of `current` and several other waves, drawn anywhere on the
    // body or, half of them, near `current`.
    const roomiest = <T extends FittedWave | null>(current: T): FittedWave | T => {
      let best: FittedWave | T = current;
      let bestRoom = current ? room(current.box) : -1;
      for (let spot = 0; spot < 24 && bestRoom < 1; spot += 1) {
        const wave = current && spot % 2 === 1 ? nudge(current) : drawWave();
        if (!wave || crowded(wave.box) || !inBody(wave.box)) {
          continue;
        }
        const around = room(wave.box);
        if (around > bestRoom) {
          best = wave;
          bestRoom = around;
        }
      }
      return best;
    };
    // A small body, of three waves or fewer, is laid out afresh, since where so
    // few waves fall shows; a bigger one keeps the rows' waves and gains the
    // rest. The new waves all go in first, then each moves to a roomier spot
    // when one turns up, a few times over, so they settle evenly; any still
    // cramped after that is dropped, the most cramped first.
    const fresh = target <= 3;
    if (fresh) {
      own.forEach(unplace);
    }
    const added: PlacedWave[] = [];
    const kept = fresh ? 0 : own.length;
    for (let round = 0; kept + added.length < target && round < 2 * target; round += 1) {
      const wave = roomiest(null);
      if (wave) {
        commit(wave);
        added.push(placed[placed.length - 1]);
      }
    }
    for (let pass = 0; pass < 3; pass += 1) {
      for (const wave of added) {
        unplace(wave);
        const { shape, v, box } = roomiest(wave);
        Object.assign(wave, { shape, v, box });
        placed.push(wave);
      }
    }
    for (;;) {
      let worst: PlacedWave | null = null;
      let worstRoom = 0.4;
      for (const wave of added) {
        unplace(wave);
        const around = room(wave.box);
        placed.push(wave);
        if (around < worstRoom) {
          worst = wave;
          worstRoom = around;
        }
      }
      if (!worst) {
        break;
      }
      unplace(worst);
      added.splice(added.indexOf(worst), 1);
    }
    // Never leave a body with fewer waves than the rows gave it.
    if (fresh && added.length < own.length) {
      added.forEach(unplace);
      placed.push(...own);
    }
  }

  // A lake on its own that still has no wave gets one, off its center.
  lakes.forEach((lake, index) => {
    if (!isIsolatedRect(lake, index, lakes)) {
      return;
    }
    if (placed.some(({ box }) => inLake(lake, toWorld((box.u0 + box.u1) / 2, box.v1)))) {
      return;
    }
    const size = (6 + random() * 3) * k;
    const cx = lake.x + lake.width * (0.4 + random() * 0.2);
    const cy = lake.y + lake.height * (0.4 + random() * 0.2);
    // The waterline sits a little below the point, so the crest centers on it.
    if (rotated) {
      place(cy, map.width - cx + size * 0.4, size);
    } else {
      place(cx, cy + size * 0.4, size);
    }
  });

  for (const wave of placed) {
    emit(wave.path, wave.shape, wave.box.u0, wave.v);
  }
  return { faint, clear };
}

/** A few wavy grain lines along a wall's length, kept inside the wall. */
function traceWallGrain(path: Path2D, wall: Rect, index: number): void {
  const vertical = wall.height >= wall.width;
  const length = vertical ? wall.height : wall.width;
  const across = vertical ? wall.width : wall.height;
  if (length < 12 || across < 8) {
    return;
  }
  const lines = Math.max(2, Math.min(5, Math.round(across / 11)));
  const inset = Math.min(5, length * 0.08);
  for (let line = 0; line < lines; line += 1) {
    const seed = noise(index * 31 + line * 7 + 1);
    const lateral = across * (0.18 + (0.64 * (line + 0.5)) / lines) + (seed - 0.5) * across * 0.06;
    const bend = (seed - 0.5) * across * 0.18;
    const drift = (noise(index * 17 + line * 13 + 5) - 0.5) * across * 0.08;
    if (vertical) {
      const x = wall.x + lateral;
      path.moveTo(x, wall.y + inset);
      path.quadraticCurveTo(x + bend, wall.y + length / 2, x + drift, wall.y + length - inset);
    } else {
      const y = wall.y + lateral;
      path.moveTo(wall.x + inset, y);
      path.quadraticCurveTo(wall.x + length / 2, y + bend, wall.x + length - inset, y + drift);
    }
  }
}

/** A repeatable pseudo-random number in [0, 1) for decoration (never game state). */
function noise(n: number): number {
  const s = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return s - Math.floor(s);
}

/** A small seeded generator, so decoration comes out the same every time it is drawn. */
function seededRandom(key: string): () => number {
  let state = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    state = Math.imul(state ^ key.charCodeAt(i), 16777619);
  }
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
