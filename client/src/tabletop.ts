import type { TeamId } from './types';

/*
 * The Tabletop look: painted wooden tokens flicked across a felt table, with
 * chalk for every mark. This module holds the palette and the art of each
 * piece, shared by the board (canvas) and the squad lists (SVG), so a piece
 * looks the same in both places.
 */

export const TABLETOP = {
  felt: '#1e5a44',
  feltLight: '#246650',
  feltDark: '#184c39',
  chalk: '#f5efe0',
  frame: '#5a3a22',
  frameLine: '#24160d',
  oak: '#b98552',
  oakGrain: '#8a5a32',
  oakEdge: '#4a2f1b',
  water: '#2f78bd',
  waterEdge: '#173c60',
  waterGlint: '#c4e6fc',
  birch: '#f0dcb2',
  birchGrain: '#c49a63',
  teak: '#a87443',
  teakGrain: '#6e4520',
  bloodwood: '#8c2622',
  bloodwoodGrain: '#551210',
  ivory: '#f8eedb',
  ivoryGrain: '#cfb38b',
  purpleheart: '#6d3358',
  brass: '#d9b45a',
  ink: '#2b1b10',
  inkDeep: '#24160d',
  gold: '#f2c94c',
  goldLeaf: '#f2d27a',
  goldInk: '#7a4d0b',
  flame: '#f5a524',
  flameCore: '#ffe9a8',
  dartShaft: '#7a5230',
  hpTrack: '#1a120c',
  stone: '#7d7468',
  stoneFace: '#a59a8a',
  stoneInk: '#2b2219',
  fog: '10, 22, 17',
} as const;

/** Team colours. styles.css repeats them as --team-one and --team-two. */
export const TEAM_COLORS: Record<TeamId, string> = {
  0: '#2d5bd8',
  1: '#e8662a',
};

/** Each team's colour mixed half and half with chalk: light enough to read on the felt. */
export const TEAM_CHALK: Record<TeamId, string> = {
  0: '#91a5dc',
  1: '#eeab85',
};

/** Token art is drawn ten units to the token's radius; scale by radius / TOKEN_RADIUS. */
export const TOKEN_RADIUS = 10;

const TEAM = 'team';

interface TokenOp {
  /** SVG path data, in token units. */
  d: string;
  fill?: string;
  stroke?: string;
  width?: number;
  alpha?: number;
  /** Round caps and joins. */
  round?: boolean;
  /** Turns the op about the token centre, in degrees (clockwise on screen). */
  rotate?: number;
  /** Scales the op about the token centre, after any turn. */
  scale?: number;
}

interface TokenArt {
  /** The edge and shadow: the round rim unless the piece never moves. */
  rim?: TokenOp[];
  /** Upright on screen. */
  face: TokenOp[];
  /** Over the face, turned to point at the enemy side. No piece has one now. */
  aimed?: TokenOp[];
}

function circle(r: number, cx = 0, cy = 0): string {
  return `M${cx - r} ${cy}A${r} ${r} 0 1 1 ${cx + r} ${cy}A${r} ${r} 0 1 1 ${cx - r} ${cy}Z`;
}

// The painted rim every token shares: a drop shadow, the team colour, an ink
// edge and a glint. Lit from the top left of the screen.
const RIM: TokenOp[] = [
  { d: circle(10, 1.4, 2), fill: '#000', alpha: 0.32 },
  { d: circle(10), fill: TEAM, stroke: TABLETOP.inkDeep, width: 0.9 },
  { d: 'M-7.6 -5A9.2 9.2 0 0 1 3 -8.8', stroke: '#fff', width: 1, alpha: 0.3, round: true },
];

function roundSquare(half: number, r: number, cx = 0, cy = 0): string {
  const left = cx - half;
  const right = cx + half;
  const top = cy - half;
  const bottom = cy + half;
  return (
    `M${left + r} ${top}H${right - r}A${r} ${r} 0 0 1 ${right} ${top + r}` +
    `V${bottom - r}A${r} ${r} 0 0 1 ${right - r} ${bottom}` +
    `H${left + r}A${r} ${r} 0 0 1 ${left} ${bottom - r}` +
    `V${top + r}A${r} ${r} 0 0 1 ${left + r} ${top}Z`
  );
}

/** A brass screw head with its slot. */
function screw(x: number, y: number, r: number): TokenOp[] {
  const s = r * 0.62;
  return [
    { d: circle(r, x, y), fill: TABLETOP.brass, stroke: TABLETOP.inkDeep, width: 0.45 },
    { d: `M${x - s} ${y + s}L${x + s} ${y - s}`, stroke: TABLETOP.inkDeep, width: 0.4, round: true },
  ];
}

// Base and VIP never move. Instead of a round rim they stand on a square
// plinth in the team colour, screwed down at the corners, with a shadow low
// to the table. Its sides and corners keep within an eighth of the token's
// radius of the round footprint the piece collides with.
const PLINTH: TokenOp[] = [
  { d: roundSquare(8.8, 3, 0.7, 1), fill: '#000', alpha: 0.42 },
  { d: roundSquare(8.8, 3), fill: TEAM, stroke: TABLETOP.inkDeep, width: 0.9 },
  { d: 'M-8 -2.5V-5.8A2.2 2.2 0 0 1 -5.8 -8H2.5', stroke: '#fff', width: 0.9, alpha: 0.3, round: true },
  ...screw(-6.55, -6.55, 1.2),
  ...screw(6.55, -6.55, 1.2),
  ...screw(6.55, 6.55, 1.2),
  ...screw(-6.55, 6.55, 1.2),
];

interface Wood {
  face: string;
  grain: string;
  grainAlpha: number;
  /** A ring round the face, where it meets the rim. */
  inlay?: string;
}

const BIRCH: Wood = { face: TABLETOP.birch, grain: TABLETOP.birchGrain, grainAlpha: 0.6 };
const TEAK: Wood = { face: TABLETOP.teak, grain: TABLETOP.teakGrain, grainAlpha: 0.7 };
const BLOODWOOD: Wood = { face: TABLETOP.bloodwood, grain: TABLETOP.bloodwoodGrain, grainAlpha: 0.75 };
const IVORY: Wood = {
  face: TABLETOP.ivory,
  grain: TABLETOP.ivoryGrain,
  grainAlpha: 0.45,
  inlay: TABLETOP.purpleheart,
};

const GRAIN = 'M-6.6 -2.6Q0 -5 6.6 -2.6M-7 1.2Q0 -1 7 1.2M-6 4.6Q0 2.8 6 4.6';

/**
 * A wooden face of radius `r` inlaid in the rim, with three lines of grain,
 * and the wood's ring, if it has one, where the face meets the rim.
 */
function woodFace(wood: Wood, r = 7.4): TokenOp[] {
  const grain: TokenOp = { d: GRAIN, stroke: wood.grain, width: 0.45, alpha: wood.grainAlpha };
  if (r !== 7.4) {
    grain.scale = r / 7.4;
  }
  const ops: TokenOp[] = [
    { d: circle(r), fill: wood.face },
    grain,
    { d: circle(r), stroke: TABLETOP.inkDeep, width: 0.6, alpha: 0.35 },
  ];
  if (wood.inlay) {
    ops.push({ d: circle(r + 0.15), stroke: wood.inlay, width: 0.8, alpha: 0.95 });
  }
  return ops;
}

// Blade, crossguard, grip and pommel, every part wound the same way so the
// overlaps fill as one shape. Drawn upright, then laid on the diagonal.
const SWORD =
  'M0 -6.2L1.35 -4.7V2H-1.35V-4.7Z' +
  'M-3.7 1.7H3.7A0.7 0.7 0 0 1 3.7 3.1H-3.7A0.7 0.7 0 0 1 -3.7 1.7Z' +
  'M-0.8 2.9H0.8V5.2H-0.8Z' +
  circle(1.05, 0, 5.85);
const SWORD_FULLER = 'M0 -4.5V1.2';

// A drawn bow with its arrow, pointing along +x.
const BOW = 'M-2.6 -6.9Q8.6 0 -2.6 6.9';
const BOW_STRING = 'M-2.6 -6.9L-5 0L-2.6 6.9';
const ARROW_SHAFT = 'M-5 0H5.4';
const ARROW_HEAD = 'M7.9 0L4.9 -2.1V2.1Z';
const ARROW_FLETCHING = 'M-4.2 0L-6 -1.8M-4.2 0L-6 1.8';

const FLAME =
  'M0.5 -5.4C3.5 -2.5 4.6 -0.2 4 2.2C3.4 4.4 1.7 5.3 0 5.3C-1.9 5.3 -3.5 4.2 -4 2.2' +
  'C-4.4 0 -2.9 -1.7 -1.5 -2.9C-1.3 -1.4 -0.4 -0.6 0.4 -0.4C0.2 -2.2 -0.2 -3.8 0.5 -5.4Z';
const FLAME_CORE = 'M0 0.9C1.3 2 1.7 3 1.2 3.9C0.7 4.5 -0.8 4.5 -1.2 3.9C-1.7 3 -1 1.8 0 0.9Z';

const STAR =
  'M0 -8.6L2.35 -3.24L8.18 -2.66L3.8 1.24L5.05 6.96L0 4L-5.05 6.96L-3.8 1.24L-8.18 -2.66L-2.35 -3.24Z';
const CROWN = 'M-2.2 1.3L-2.5 -1.4L-1 -0.3L0 -2.1L1 -0.3L2.5 -1.4L2.2 1.3Z';

const KEEP_PLATE =
  'M-4.6 -5.8H4.6A1.2 1.2 0 0 1 5.8 -4.6V4.6A1.2 1.2 0 0 1 4.6 5.8H-4.6A1.2 1.2 0 0 1 -5.8 4.6V-4.6A1.2 1.2 0 0 1 -4.6 -5.8Z';
// A chess rook: a notched crown, a waist and a stepped foot. Solid, with no
// door: on a phone the whole token is about 30 pixels across, and a door
// splits the foot into two legs that read as a W under the merlons.
const KEEP_ROOK =
  'M-3.5 -4.3H-2V-3.1H-0.75V-4.3H0.75V-3.1H2V-4.3H3.5V-2L2.35 -1.2L2.75 2.1H3.45V3.1H4V4.3' +
  'H-4V3.1H-3.45V2.1H-2.75L-2.35 -1.2L-3.5 -2Z';

const ARCHER_SCALE = 0.84;

// The archer's bow and arrow lie on the soldier's sword diagonal, pointing up
// and to the right, in chalk outlined in ink: ink alone sinks into the dark
// teak. Every part is drawn wider in ink first, then in chalk over it.
const BOW_PARTS: Array<{ d: string; width: number; filled?: boolean }> = [
  { d: BOW, width: 2.15 },
  { d: BOW_STRING, width: 0.8 },
  { d: ARROW_SHAFT, width: 1.4 },
  { d: ARROW_HEAD, width: 0.6, filled: true },
  { d: ARROW_FLETCHING, width: 1.15 },
];
const BOW_OUTLINE = 1.1;

function bowOps(color: string, widen: number): TokenOp[] {
  return BOW_PARTS.map((part) => ({
    d: part.d,
    ...(part.filled ? { fill: color } : {}),
    stroke: color,
    width: part.width + widen,
    round: true,
    rotate: -45,
    scale: ARCHER_SCALE,
  }));
}
const ELITE_SWORD_SCALE = 0.92;

// Each piece that moves has its own face and its own emblem, so the roles
// tell apart across the table before the emblems can be read: birch with a
// sword, teak with a bow, crimson bloodwood with a flame, and ivory ringed
// in purpleheart with crossed gold swords. The ivory is the brightest, as
// the perfect soldier plays on a big map where every piece is drawn small.
// The rim is the team colour. Base and VIP keep their gold faces, on the
// square plinth of a piece that never moves.
const TOKEN_ART: Record<string, TokenArt> = {
  soldier: {
    face: [
      ...woodFace(BIRCH),
      { d: SWORD, fill: TABLETOP.ink, rotate: 45 },
      {
        d: SWORD_FULLER,
        stroke: TABLETOP.birch,
        width: 0.55,
        alpha: 0.55,
        round: true,
        rotate: 45,
      },
    ],
  },
  archer: {
    face: [...woodFace(TEAK), ...bowOps(TABLETOP.inkDeep, BOW_OUTLINE), ...bowOps(TABLETOP.chalk, 0)],
  },
  mage: {
    face: [
      ...woodFace(BLOODWOOD),
      { d: FLAME, fill: TABLETOP.flame },
      { d: FLAME_CORE, fill: TABLETOP.flameCore },
    ],
  },
  'perfect-soldier': {
    face: [
      ...woodFace(IVORY, 7.6),
      // The second sword is outlined in the face's colour, so the two part.
      {
        d: SWORD,
        fill: TABLETOP.gold,
        stroke: TABLETOP.inkDeep,
        width: 0.55,
        round: true,
        rotate: 45,
        scale: ELITE_SWORD_SCALE,
      },
      {
        d: SWORD,
        stroke: TABLETOP.ivory,
        width: 1.3,
        round: true,
        rotate: -45,
        scale: ELITE_SWORD_SCALE,
      },
      {
        d: SWORD,
        fill: TABLETOP.gold,
        stroke: TABLETOP.inkDeep,
        width: 0.55,
        round: true,
        rotate: -45,
        scale: ELITE_SWORD_SCALE,
      },
    ],
  },
  vip: {
    rim: PLINTH,
    face: [
      {
        d: STAR,
        fill: TABLETOP.gold,
        stroke: TABLETOP.goldInk,
        width: 0.7,
        round: true,
        scale: 0.74,
      },
      { d: CROWN, fill: TABLETOP.goldInk, scale: 0.74 },
    ],
  },
  base: {
    rim: PLINTH,
    face: [
      {
        d: KEEP_PLATE,
        fill: TABLETOP.goldLeaf,
        stroke: TABLETOP.goldInk,
        width: 0.7,
        scale: 0.88,
      },
      { d: KEEP_ROOK, fill: TABLETOP.goldInk },
    ],
  },
};

const PLAIN_ART: TokenArt = { face: woodFace(BIRCH) };

function artFor(unitId: string): TokenArt {
  return TOKEN_ART[unitId] ?? PLAIN_ART;
}

function parseHex(color: string): [number, number, number] {
  const hex = color.replace('#', '');
  const value = parseInt(hex.length === 3 ? hex.replace(/./g, '$&$&') : hex, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** `a` blended toward `b` by `t` (0..1); both #rrggbb or #rgb. */
export function mixColors(a: string, b: string, t: number): string {
  const [ar, ag, ab] = parseHex(a);
  const [br, bg, bb] = parseHex(b);
  const mix = (from: number, to: number) => Math.round(from + (to - from) * t);
  return `rgb(${mix(ar, br)},${mix(ag, bg)},${mix(ab, bb)})`;
}

function resolvePaint(paint: string, teamColor: string): string {
  return paint === TEAM ? teamColor : paint;
}

const pathCache = new Map<string, Path2D>();

function pathFor(d: string): Path2D {
  let path = pathCache.get(d);
  if (!path) {
    path = new Path2D(d);
    pathCache.set(d, path);
  }
  return path;
}

function paintOps(ctx: CanvasRenderingContext2D, ops: TokenOp[], teamColor: string): void {
  const baseAlpha = ctx.globalAlpha;
  for (const op of ops) {
    const path = pathFor(op.d);
    const moved = Boolean(op.rotate || op.scale);
    if (moved) {
      ctx.save();
      if (op.rotate) {
        ctx.rotate((op.rotate * Math.PI) / 180);
      }
      if (op.scale) {
        ctx.scale(op.scale, op.scale);
      }
    }
    ctx.globalAlpha = baseAlpha * (op.alpha ?? 1);
    if (op.fill) {
      ctx.fillStyle = resolvePaint(op.fill, teamColor);
      ctx.fill(path);
    }
    if (op.stroke) {
      ctx.strokeStyle = resolvePaint(op.stroke, teamColor);
      ctx.lineWidth = op.width ?? 1;
      ctx.lineCap = op.round ? 'round' : 'butt';
      ctx.lineJoin = op.round ? 'round' : 'miter';
      ctx.stroke(path);
    }
    if (moved) {
      ctx.restore();
    }
  }
  ctx.globalAlpha = baseAlpha;
}

/**
 * Paints a unit's token centred on the context origin, TOKEN_RADIUS units to
 * its radius (scale the context first). Draw it in a frame that is upright on
 * screen; `faceAngle` (radians, in that frame) turns an aimed emblem.
 */
export function paintToken(
  ctx: CanvasRenderingContext2D,
  unitId: string,
  teamColor: string,
  faceAngle = 0,
): void {
  const art = artFor(unitId);
  ctx.setLineDash([]);
  paintOps(ctx, art.rim ?? RIM, teamColor);
  paintOps(ctx, art.face, teamColor);
  if (art.aimed) {
    ctx.save();
    ctx.rotate(faceAngle);
    paintOps(ctx, art.aimed, teamColor);
    ctx.restore();
  }
}

const BURN_FLAME =
  'M0 -5C2.6 -2.4 3.4 -0.4 2.8 1.6C2.2 3.6 1 4.4 0 4.4C-1.4 4.4 -2.8 3.4 -3 1.6' +
  'C-3.2 -0.2 -2 -1.4 -0.9 -2.4C-0.8 -1.2 -0.2 -0.6 0.4 -0.4C0.2 -2 -0.2 -3.4 0 -5Z';
const BURN_FLAME_CORE =
  'M0 0.6C0.9 1.4 1.2 2.2 0.8 2.9C0.4 3.4 -0.6 3.4 -0.9 2.9C-1.2 2.2 -0.6 1.2 0 0.6Z';

/** A small flame on a dark disc (radius 7), centred on the origin: the piece is burning. */
export function paintBurnBadge(ctx: CanvasRenderingContext2D): void {
  paintOps(
    ctx,
    [
      { d: circle(7), fill: TABLETOP.ink, alpha: 0.6 },
      { d: BURN_FLAME, fill: '#f08a2c' },
      { d: BURN_FLAME_CORE, fill: '#ffe08a' },
    ],
    TABLETOP.ink,
  );
}

/** A fallen piece: a token tipped on its side, tinted with its team colour. */
export function paintFallenToken(ctx: CanvasRenderingContext2D, teamColor: string): void {
  const baseAlpha = ctx.globalAlpha;
  ctx.setLineDash([]);
  ctx.globalAlpha = baseAlpha * 0.25;
  ctx.fillStyle = '#000';
  ctx.beginPath();
  ctx.ellipse(2, 4, 13, 6, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = baseAlpha;
  ctx.fillStyle = mixColors(teamColor, TABLETOP.stone, 0.55);
  ctx.strokeStyle = TABLETOP.stoneInk;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.ellipse(0, 0, 13, 6.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = TABLETOP.stoneFace;
  ctx.beginPath();
  ctx.ellipse(0, -1.2, 9.5, 4.2, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-3.5, -3);
  ctx.lineTo(3.5, 0.6);
  ctx.moveTo(3.5, -3);
  ctx.lineTo(-3.5, 0.6);
  ctx.stroke();
}

/** How far back a dart reaches from its centre, before its chalk trail starts. */
const DART_TAIL = 27;
const DART_TRAIL_MAX = 90;

/**
 * A wooden dart flying along +x with its tip just ahead of the origin (a
 * projectile of radius 6), and a chalk trail back along the way it came, up to
 * `travelled` units long.
 */
export function paintDart(
  ctx: CanvasRenderingContext2D,
  teamColor: string,
  travelled: number,
): void {
  ctx.lineCap = 'round';
  const trail = Math.min(travelled, DART_TAIL + DART_TRAIL_MAX);
  if (trail > DART_TAIL + 6) {
    ctx.save();
    ctx.globalAlpha *= 0.35;
    ctx.strokeStyle = TABLETOP.chalk;
    ctx.lineWidth = 3;
    ctx.setLineDash([2, 9]);
    ctx.beginPath();
    ctx.moveTo(-DART_TAIL - 4, 0);
    ctx.lineTo(-trail, 0);
    ctx.stroke();
    ctx.restore();
  }
  ctx.setLineDash([]);
  ctx.strokeStyle = TABLETOP.dartShaft;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(-1, 0);
  ctx.lineTo(-26, 0);
  ctx.stroke();
  ctx.fillStyle = TABLETOP.ink;
  ctx.beginPath();
  ctx.moveTo(8, 0);
  ctx.lineTo(-2, -4.5);
  ctx.lineTo(-2, 4.5);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = teamColor;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(-20, 0);
  ctx.lineTo(-DART_TAIL, -5);
  ctx.moveTo(-20, 0);
  ctx.lineTo(-DART_TAIL, 5);
  ctx.stroke();
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function appendOps(parent: Element, ops: TokenOp[], teamColor: string): void {
  for (const op of ops) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', op.d);
    path.setAttribute('fill', op.fill ? resolvePaint(op.fill, teamColor) : 'none');
    if (op.stroke) {
      path.setAttribute('stroke', resolvePaint(op.stroke, teamColor));
      path.setAttribute('stroke-width', String(op.width ?? 1));
      if (op.round) {
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
      }
    }
    if (op.alpha !== undefined) {
      path.setAttribute('opacity', String(op.alpha));
    }
    const transform = [
      op.rotate ? `rotate(${op.rotate})` : '',
      op.scale ? `scale(${op.scale})` : '',
    ].join(' ');
    if (transform.trim()) {
      path.setAttribute('transform', transform.trim());
    }
    parent.append(path);
  }
}

/**
 * The same token as an SVG icon, for the squad lists. Every emblem reads left
 * to right here, aimed ones included, whichever side the piece plays on.
 */
export function createTokenSvg(unitId: string, team: TeamId): SVGSVGElement {
  const teamColor = TEAM_COLORS[team];
  const art = artFor(unitId);
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '-12 -11.5 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'unit-token');
  appendOps(svg, art.rim ?? RIM, teamColor);
  appendOps(svg, art.face, teamColor);
  if (art.aimed) {
    appendOps(svg, art.aimed, teamColor);
  }
  return svg;
}
