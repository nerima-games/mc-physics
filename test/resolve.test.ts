/**
 * The AABB collision resolver.
 *
 * plan.md §3.4 asks for three property tests by name — energy non-increasing,
 * zero penetration, determinism — and `docs/design-notes.md` P-3 and P-6 name
 * two regressions that could not be written until there was a resolver to write
 * them against. Both are here.
 *
 * Regression names (docs/design-notes.md):
 *   physics-resolve-runs-after-integrate
 *   physics-resting-contact-is-not-a-collision
 *   physics-resolve-y-before-x
 *   physics-no-block-id-name-checks
 */
import { isDeepStrictEqual } from 'node:util'
import { Option, Result, Schema } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import * as fc from 'fast-check'
import {
  BlockAxis,
  AIR_BLOCK_ID,
  BlockId,
  EncodedBlockStateSchema,
  PositionAxis,
  blockIdOf,
  blockStateDefinitionOf,
  encodeBlockState,
  resolveBlockProperties,
  type BlockProperties,
  type BlockStateValues,
  type BlockType,
  type CollisionShape,
} from '@nerima-games/mc-kernel'
import type { BlockEnvironment } from '../src/domain/environment-types'
import {
  CONTACT_EPSILON,
  CentreY,
  HalfHeight,
  PLAYER_HALF_HEIGHT,
  PLAYER_HALF_WIDTH,
  blockAABB,
  centreOfFoot,
  collidesWith,
  entityAABB,
  intersects,
  isRestingOn,
  penetrationY,
  standingPlaneAbove,
  aabbsOfBlockShape,
  type AABB,
  type BlockShape,
} from '../src/domain/coordinates'
import {
  blockShapeForCustomState,
  blockShapeForKernelState,
  blockShapeLookupResult,
  kernelBlockStateForCell,
  CACTUS_SHAPE,
  FULL_BLOCK_SHAPE,
  PRESSURE_PLATE_SHAPE,
} from '../src/domain/shape-data'
import {
  type BlockFacing,
  type BlockHalf,
  type BlockStateFacing,
  type BlockStateConnectionValue,
  type BlockStateConnections,
  type BlockStateHinge,
  type BlockStatePart,
  type DoorHalf,
  type StairShape,
} from '../src/domain/block-shape-state'
import { resolveOptionsFromKernel } from '../src/domain/kernel-world'
import { sampleBlockHazards } from '../src/domain/environment'
import { BlockLength, BlocksPerSecond, BlocksPerSecondSquared } from '../src/domain/physical-units'
import { DeltaTimeSecs, MAX_DELTA_SECS, MIN_DELTA_SECS } from '../src/domain/delta-time'
import {
  GRAVITY_Y,
  TERMINAL_VELOCITY_Y,
  integrateBody as integrateBodyResult,
  maxFallPerStep as maxFallPerStepResult,
  type Body,
  type IntegrationOptions,
} from '../src/domain/integrate'
import {
  clampSneakEdge as clampSneakEdgeResult,
  SNEAK_EDGE_STEP_HEIGHT,
  maxSpeedWithoutTunnelling as maxSpeedWithoutTunnellingResult,
  resolveBody as resolveBodyResult,
  resolveWorld as resolveWorldResult,
  stepBody as stepBodyResult,
  stepWorld as stepWorldResult,
  type ResolveOptions,
} from '../src/domain/resolve'
import { clampAxis as clampAxisResult, resolveVertical as resolveVerticalResult } from '../src/domain/resolve-axis'
import { blockShapesAt as blockShapesAtResult, forEachCollidingBlock as forEachCollidingBlockResult } from '../src/domain/resolve-shapes'
import {
  hasGroundSupportWithinStep as hasGroundSupportWithinStepResult,
  isSupported as isSupportedResult,
  tryStepUp as tryStepUpResult,
} from '../src/domain/resolve-support'
import { resolveSweptMotion as resolveSweptMotionResult } from '../src/domain/resolve-sweep'
import { sampleOf } from './helpers/kernel-block'

const HALF_W = PLAYER_HALF_WIDTH
const HALF_H = PLAYER_HALF_HEIGHT
const DT = DeltaTimeSecs(MAX_DELTA_SECS)

type BodyInput = {
  readonly kind: Body['kind']
  readonly x: number
  readonly y: number
  readonly z: number
  readonly vx: number
  readonly vy: number
  readonly vz: number
}

type BodyOverrides = Partial<BodyInput>

type IntegrationInput = Omit<Partial<IntegrationOptions>, 'gravityY' | 'terminalVelocityY'> & {
  readonly gravityY?: number
  readonly terminalVelocityY?: number
}

type ResolveOptionsInput = Omit<Partial<ResolveOptions>, 'halfWidth' | 'halfHeight' | 'stepHeight' | 'blockPropertiesAt'> & {
  readonly halfWidth?: number
  readonly halfHeight?: number
  readonly stepHeight?: number
  readonly blockPropertiesAt?: (bx: number, by: number, bz: number) => BlockProperties | null
}

const unwrap = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isSuccess(result)) return result.success
  throw new Error('Expected Result.Success')
}

const unwrapOption = <A>(option: Option.Option<A>): A => {
  if (Option.isSome(option)) return option.value
  throw new Error('Expected Option.Some')
}

const bodyFrom = (body: BodyInput): Body => ({
  kind: body.kind,
  x: PositionAxis(body.x),
  y: CentreY(body.y),
  z: PositionAxis(body.z),
  vx: BlocksPerSecond(body.vx),
  vy: BlocksPerSecond(body.vy),
  vz: BlocksPerSecond(body.vz),
})

const integrationOptions = (options: IntegrationInput = {}): IntegrationOptions => {
  const { gravityY, terminalVelocityY, ...rest } = options
  return {
    ...rest,
    ...(gravityY === undefined ? {} : { gravityY: BlocksPerSecondSquared(gravityY) }),
    ...(terminalVelocityY === undefined ? {} : { terminalVelocityY: BlocksPerSecond(terminalVelocityY) }),
  }
}

const integrateBody = (body: BodyInput, delta: ReturnType<typeof DeltaTimeSecs>, options?: IntegrationInput): Body =>
  unwrap(integrateBodyResult(bodyFrom(body), delta, integrationOptions(options)))

const stepBody = (
  body: BodyInput,
  delta: ReturnType<typeof DeltaTimeSecs>,
  options: ResolveOptions,
  integration?: IntegrationInput,
) => unwrap(stepBodyResult(bodyFrom(body), delta, options, integrationOptions(integration)))

const resolveBody = (body: BodyInput, delta: ReturnType<typeof DeltaTimeSecs>, options: ResolveOptions) =>
  unwrap(resolveBodyResult(bodyFrom(body), delta, options))

const resolveWorld = (bodies: ReadonlyArray<BodyInput>, delta: ReturnType<typeof DeltaTimeSecs>, options: ResolveOptions) =>
  unwrap(resolveWorldResult(bodies.map(bodyFrom), delta, options))

const stepWorld = (
  bodies: ReadonlyArray<BodyInput>,
  delta: ReturnType<typeof DeltaTimeSecs>,
  options: ResolveOptions,
) => unwrap(stepWorldResult(bodies.map(bodyFrom), delta, options))

const maxFallPerStep = (delta: number) => unwrap(maxFallPerStepResult(DeltaTimeSecs(delta)))

const maxSpeedWithoutTunnelling = (halfExtent: number, blockThickness: number, delta: number) =>
  unwrap(maxSpeedWithoutTunnellingResult(BlockLength(halfExtent), BlockLength(blockThickness), DeltaTimeSecs(delta)))

const clampSneakEdge = (
  previous: { readonly x: number; readonly z: number },
  next: { readonly x: number; readonly z: number },
  sneaking: boolean,
  hasGroundSupport: (x: number, z: number, maxStepDown: number) => boolean,
) => unwrap(clampSneakEdgeResult(
  { x: PositionAxis(previous.x), z: PositionAxis(previous.z) },
  { x: PositionAxis(next.x), z: PositionAxis(next.z) },
  sneaking,
  (x, z, maxStepDown) => Result.succeed(hasGroundSupport(x, z, Number(maxStepDown))),
))

type AxisInput = { readonly blocked: boolean; readonly position: number; readonly velocity: number }
const tryStepUp = (
  body: BodyInput,
  resolvedY: number,
  alongX: AxisInput,
  alongZ: AxisInput,
  verticalVelocity: number,
  options: ResolveOptions,
) => unwrap(tryStepUpResult(
  bodyFrom(body),
  CentreY(resolvedY),
  { ...alongX, position: PositionAxis(alongX.position), velocity: BlocksPerSecond(alongX.velocity) },
  { ...alongZ, position: PositionAxis(alongZ.position), velocity: BlocksPerSecond(alongZ.velocity) },
  BlocksPerSecond(verticalVelocity),
  options,
))

/**
 * The fastest the reference's player ever moves horizontally: a sprint (5.612)
 * times the sprint-jump multiplier (1.2), from
 * `packages/entity/application/movement-service.ts:25-32`. It lives here rather
 * than in `domain/` because it is a gameplay value and belongs to mc-sim
 * (`docs/responsibility.md` §3) — the resolver only needs to be safe at it.
 */
const REFERENCE_TOP_SPEED = 5.612 * 1.2

/** Solid everywhere up to and including `topCell`; air above. A world floor. */
type SolidPredicate = (bx: number, by: number, bz: number) => boolean

const groundUpTo =
  (topCell: number): SolidPredicate =>
  (_bx, by, _bz) =>
    by <= topCell

const FULL_BLOCK_PROPERTIES = unwrap(resolveBlockProperties({ collisionShape: 'full' }))
const EMPTY_ENVIRONMENT: BlockEnvironment = { blockAt: () => Result.succeed(null) }
const propertiesFor = (collisionShape: CollisionShape): BlockProperties =>
  unwrap(resolveBlockProperties({ collisionShape }))

const propertiesAt = (isSolid: SolidPredicate): ResolveOptions['blockPropertiesAt'] => (bx, by, bz) =>
  Result.succeed(isSolid(bx, by, bz) ? FULL_BLOCK_PROPERTIES : null)

const withWorld = (isSolid: SolidPredicate, extra: ResolveOptionsInput = {}): ResolveOptions => {
  const { halfWidth = Number(HALF_W), halfHeight = Number(HALF_H), stepHeight, environment = EMPTY_ENVIRONMENT, blockPropertiesAt, ...options } = extra
  return {
    halfWidth: BlockLength(halfWidth),
    halfHeight: HalfHeight(halfHeight),
    environment,
    blockPropertiesAt: blockPropertiesAt === undefined
      ? propertiesAt(isSolid)
      : (bx, by, bz) => Result.succeed(blockPropertiesAt(bx, by, bz)),
    ...options,
    ...(stepHeight === undefined ? {} : { stepHeight: BlockLength(stepHeight) }),
  }
}

/** The centre Y at which a body of PLAYER_HALF_HEIGHT rests on top of `surfaceCell`. */
const restingCentre = (surfaceCell: number): CentreY =>
  unwrap(centreOfFoot(unwrap(standingPlaneAbove(BlockAxis(surfaceCell))), HALF_H))

const standingOn = (surfaceCell: number, over: BodyOverrides = {}): Body => bodyFrom({
  kind: 'dynamic',
  x: 0.5,
  y: restingCentre(surfaceCell),
  z: 0.5,
  vx: 0,
  vy: 0,
  vz: 0,
  ...over,
})

const bodyAt = (x: number, y: number, z: number, vx = 0, vy = 0, vz = 0): Body =>
  bodyFrom({ kind: 'dynamic', x, y, z, vx, vy, vz })

const localShape = (shape: Omit<AABB, 'minX' | 'minY' | 'minZ' | 'maxX' | 'maxY' | 'maxZ'> & {
  readonly minX: number
  readonly minY: number
  readonly minZ: number
  readonly maxX: number
  readonly maxY: number
  readonly maxZ: number
}): AABB => ({
  minX: unwrap(PositionAxis.result(shape.minX)),
  minY: unwrap(PositionAxis.result(shape.minY)),
  minZ: unwrap(PositionAxis.result(shape.minZ)),
  maxX: unwrap(PositionAxis.result(shape.maxX)),
  maxY: unwrap(PositionAxis.result(shape.maxY)),
  maxZ: unwrap(PositionAxis.result(shape.maxZ)),
})

type BoxTuple = readonly [number, number, number, number, number, number]

type BlockShapeStateInput =
  | Readonly<{ kind: 'slab'; type: Extract<BlockStateValues['type'], 'bottom' | 'top' | 'double'> }>
  | Readonly<{ kind: 'stairs'; facing: BlockFacing; half: BlockHalf; shape: StairShape }>
  | Readonly<{ kind: 'fence'; connections?: BlockStateConnections }>
  | Readonly<{ kind: 'wall'; connections?: BlockStateConnections }>
  | Readonly<{ kind: 'door'; facing: BlockFacing; half: DoorHalf; hinge: BlockStateHinge; open: boolean }>
  | Readonly<{ kind: 'trapdoor'; facing: BlockFacing; half: BlockHalf; open: boolean }>
  | Readonly<{ kind: 'bed'; facing: BlockFacing; part: BlockStatePart }>
  | Readonly<{ kind: 'carpet' }>
  | Readonly<{ kind: 'snow'; layers: NonNullable<BlockStateValues['layers']> }>
  | Readonly<{ kind: 'soulSand' }>
  | Readonly<{ kind: 'cactus' }>
  | Readonly<{ kind: 'pressurePlate'; powered: boolean }>

type KernelShapeStateInput = Extract<
  BlockShapeStateInput,
  { kind: 'slab' | 'stairs' | 'door' | 'bed' | 'snow' | 'pressurePlate' }
>

const shapeTuples = (shape: BlockShape | null): ReadonlyArray<BoxTuple> => shape === null
  ? []
  : aabbsOfBlockShape(shape).map((box) => [
      Number(box.minX), Number(box.minY), Number(box.minZ),
      Number(box.maxX), Number(box.maxY), Number(box.maxZ),
    ] as const)

const tuplesOfAABBs = (boxes: ReadonlyArray<AABB>): ReadonlyArray<BoxTuple> => boxes.map((box) => [
  Number(box.minX), Number(box.minY), Number(box.minZ),
  Number(box.maxX), Number(box.maxY), Number(box.maxZ),
] as const)

const blockIdFor = (blockType: BlockType) => unwrapOption(blockIdOf(blockType))

const kernelStateShapeTuples = (
  blockType: BlockType,
  values?: BlockStateValues,
): ReadonlyArray<BoxTuple> => {
  const blockId = blockIdFor(blockType)
  const encoded = typeof values === 'undefined' ? undefined : unwrap(encodeBlockState(blockId, values))
  const options = resolveOptionsFromKernel({
    blockIdAt: () => blockId,
    blockStateAt: () => encoded,
    halfWidth: BlockLength(0.1),
    halfHeight: HalfHeight(0.1),
  })
  return tuplesOfAABBs(unwrap(blockShapesAtResult(options, 0, 0, 0)))
}

describe('nightly step collision shapes', () => {
  const cases = [
    { type: 'lily_pad', box: [1 / 16, 0, 1 / 16, 15 / 16, 1.5 / 16, 15 / 16], height: 1.5 / 16 },
    { type: 'repeater', box: [0, 0, 0, 1, 2 / 16, 1], height: 2 / 16 },
    { type: 'comparator', box: [0, 0, 0, 1, 2 / 16, 1], height: 2 / 16 },
    { type: 'wither_skeleton_skull', box: [4 / 16, 0, 4 / 16, 12 / 16, 8 / 16, 12 / 16], height: 8 / 16 },
  ] as const

  it.each(cases)('resolves translated coordinates for $type and leaves adjacent air empty', ({ type, box }) => {
    const id = blockIdFor(type)
    const options = resolveOptionsFromKernel({
      blockIdAt: (x, y, z) => x === 2 && y === 3 && z === -1 ? id : null,
      blockStateAt: () => undefined,
      halfWidth: BlockLength(0.3),
      halfHeight: HALF_H,
    })
    expect(tuplesOfAABBs(unwrap(blockShapesAtResult(options, 2, 3, -1)))).toEqual([
      [box[0] + 2, box[1] + 3, box[2] - 1, box[3] + 2, box[4] + 3, box[5] - 1],
    ])
    expect(unwrap(blockShapesAtResult(options, 2, 3, 0))).toEqual([])
  })

  it('keeps each shape across all supported block states', () => {
    for (const facing of ['north', 'south', 'west', 'east'] as const) {
      for (const powered of [false, true]) {
        for (const delay of [1, 2, 3, 4] as const) {
          for (const locked of [false, true]) {
            expect(kernelStateShapeTuples('repeater', { facing, powered, delay, locked })).toEqual([cases[1].box])
          }
        }
        for (const mode of ['compare', 'subtract'] as const) {
          expect(kernelStateShapeTuples('comparator', { facing, powered, mode })).toEqual([cases[2].box])
        }
      }
    }
    for (const powered of [false, true]) {
      for (const rotation of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const) {
        expect(kernelStateShapeTuples('wither_skeleton_skull', { powered, rotation })).toEqual([cases[3].box])
      }
    }
    expect(kernelStateShapeTuples('lily_pad', {})).toEqual([cases[0].box])
  })

  it.each(cases)('walks up and past $type while missing it outside its space', ({ type, height }) => {
    const id = blockIdFor(type)
    const stone = blockIdFor('stone')
    const options = resolveOptionsFromKernel({
      blockIdAt: (x, y, z) => {
        if (y === 0) return stone
        return x === 1 && y === 1 && z === 0 ? id : null
      },
      blockStateAt: () => undefined,
      halfWidth: HALF_W,
      halfHeight: HALF_H,
      stepHeight: BlockLength(0.6),
    })
    const walk = (z: number) => {
      let body = standingOn(0, { x: 0.2, z, vx: 3 })
      let peak = Number(body.y) - Number(HALF_H)
      for (let tick = 0; tick < 20; tick++) {
        body = stepBody(body, DT, options).body
        peak = Math.max(peak, Number(body.y) - Number(HALF_H))
      }
      return { body, peak }
    }
    const across = walk(0.5)
    const outside = walk(1.4)
    expect(across.peak).toBeCloseTo(1 + height, 8)
    expect(across.body.x).toBeGreaterThan(2.3)
    expect(outside.peak).toBeCloseTo(1, 8)
    expect(outside.body.x).toBeGreaterThan(2.3)
  })
})

describe('brewing stand and cauldron collision shapes', () => {
  it('matches the extracted brewing stand boxes', () => {
    expect(kernelStateShapeTuples('brewing_stand')).toEqual([
      [0.0625, 0, 0.0625, 0.9375, 0.125, 0.9375],
      [0.4375, 0.125, 0.4375, 0.5625, 0.875, 0.5625],
    ])
  })

  it.each(['cauldron', 'water_cauldron'] as const)('matches the extracted %s boxes', (blockType) => {
    expect(kernelStateShapeTuples(blockType)).toEqual([
      [0, 0.1875, 0, 1, 0.25, 1], [0.875, 0.1875, 0, 1, 1, 1], [0, 0.1875, 0, 0.125, 1, 1],
      [0, 0.1875, 0.875, 1, 1, 1], [0, 0.1875, 0, 1, 1, 0.125],
      [0.75, 0, 0, 1, 1, 0.125], [0, 0, 0.875, 0.25, 1, 1], [0.875, 0, 0.75, 1, 1, 1],
      [0, 0, 0, 0.25, 1, 0.125], [0.75, 0, 0.875, 1, 1, 1], [0, 0, 0, 0.125, 1, 0.25],
      [0.875, 0, 0, 1, 1, 0.25], [0, 0, 0.75, 0.125, 1, 1],
    ])
  })

  it.each(['cauldron', 'water_cauldron'] as const)('keeps the %s cavity open and its walls, floor, and feet solid', (blockType) => {
    const boxes = kernelStateShapeTuples(blockType)
    const overlaps = (probe: BoxTuple) => boxes.some((box) =>
      box[0] < probe[3] && box[3] > probe[0] &&
      box[1] < probe[4] && box[4] > probe[1] &&
      box[2] < probe[5] && box[5] > probe[2],
    )
    expect(overlaps([0.4, 0.4, 0.4, 0.6, 0.6, 0.6])).toBe(false)
    expect(overlaps([0.4, 0.1, 0.4, 0.6, 0.1875, 0.6])).toBe(false)
    expect(overlaps([0.4, 0.1875, 0.4, 0.6, 0.2, 0.6])).toBe(true)
    expect(overlaps([0.01, 0.4, 0.4, 0.1, 0.6, 0.6])).toBe(true)
    expect(overlaps([0.01, 0.01, 0.01, 0.1, 0.1, 0.1])).toBe(true)
    expect(overlaps([1, 0.4, 0.4, 1.1, 0.6, 0.6])).toBe(false)
  })

  it('uses the same shape for all bottle and water levels', () => {
    const brewingShape = kernelStateShapeTuples('brewing_stand')
    for (const hasBottle0 of [false, true]) {
      for (const hasBottle1 of [false, true]) {
        for (const hasBottle2 of [false, true]) {
          expect(kernelStateShapeTuples('brewing_stand', {
            has_bottle_0: hasBottle0, has_bottle_1: hasBottle1, has_bottle_2: hasBottle2,
          })).toEqual(brewingShape)
        }
      }
    }
    const levels: ReadonlyArray<NonNullable<BlockStateValues['level']>> = [1, 2, 3]
    for (const level of levels) {
      expect(kernelStateShapeTuples('water_cauldron', { level })).toEqual(kernelStateShapeTuples('cauldron'))
    }
  })

  it.each(['brewing_stand', 'cauldron', 'water_cauldron'] as const)('preserves overrides and validation for %s', (blockType) => {
    const blockId = blockIdFor(blockType)
    const options = resolveOptionsFromKernel({
      blockIdAt: () => blockId,
      blockStateAt: () => undefined,
      blockShapeAt: () => null,
      halfWidth: BlockLength(0.1),
      halfHeight: HalfHeight(0.1),
    })
    expect(unwrap(blockShapesAtResult(options, 0, 0, 0))).toEqual([])
    const reservedState = Schema.decodeUnknownSync(EncodedBlockStateSchema)(0xffff_ffff)
    expect(Result.isFailure(kernelBlockStateForCell(blockId, reservedState))).toBe(true)
  })
})

const SIX_WAY_FACINGS = ['north', 'east', 'south', 'west', 'up', 'down'] as const satisfies readonly BlockStateFacing[]
const HORIZONTAL_FACINGS = ['north', 'south', 'west', 'east'] as const satisfies readonly BlockFacing[]
const sortedBoxTuples = (boxes: ReadonlyArray<BoxTuple>): ReadonlyArray<BoxTuple> => [...boxes].sort((left, right) => {
  if (left[0] !== right[0]) return left[0] - right[0]
  if (left[1] !== right[1]) return left[1] - right[1]
  if (left[2] !== right[2]) return left[2] - right[2]
  if (left[3] !== right[3]) return left[3] - right[3]
  if (left[4] !== right[4]) return left[4] - right[4]
  return left[5] - right[5]
})

const chorusOccupiedSixteenths = (boxes: ReadonlyArray<BoxTuple>): string => {
  const occupied: Array<string> = []
  for (let x = 0; x < 16; x += 1) {
    for (let y = 0; y < 16; y += 1) {
      for (let z = 0; z < 16; z += 1) {
        const point: readonly [number, number, number] = [(x + 0.5) / 16, (y + 0.5) / 16, (z + 0.5) / 16]
        if (boxes.some(([minX, minY, minZ, maxX, maxY, maxZ]) =>
          point[0] >= minX && point[0] < maxX &&
          point[1] >= minY && point[1] < maxY &&
          point[2] >= minZ && point[2] < maxZ)) {
          occupied.push(`${x},${y},${z}`)
        }
      }
    }
  }
  return occupied.join('|')
}

const kernelShapeStateInput = (state: KernelShapeStateInput): Readonly<{ blockType: BlockType; values: BlockStateValues }> => {
  const blockType = ({
    slab: 'stone_slab',
    stairs: 'oak_stairs',
    door: 'door',
    bed: 'bed',
    snow: 'snow',
    pressurePlate: 'pressure_plate',
  } as const)[state.kind]
  let values: BlockStateValues = {}
  switch (state.kind) {
    case 'slab':
      values = { type: state.type }
      break
    case 'stairs':
      values = { facing: state.facing, half: state.half, shape: state.shape }
      break
    case 'door':
      values = { facing: state.facing, half: state.half, hinge: state.hinge, open: state.open }
      break
    case 'bed':
      values = { facing: state.facing, part: state.part }
      break
    case 'snow':
      values = { layers: state.layers }
      break
    case 'pressurePlate':
      values = { powered: state.powered }
      break
    default: {
      const exhaustiveState: never = state
      return exhaustiveState
    }
  }
  return { blockType, values }
}

const optionsForShapeState = (
  state: BlockShapeStateInput,
  isTargetCell: (bx: number, by: number, bz: number) => boolean,
): ResolveOptions => {
  if (state.kind === 'fence' || state.kind === 'wall' || state.kind === 'trapdoor' || state.kind === 'carpet' || state.kind === 'soulSand') {
    return withWorld(() => false, {
      halfWidth: 0.1,
      halfHeight: 0.1,
      blockPropertiesAt: () => propertiesFor('none'),
      customBlockShapeStateAt: (bx, by, bz) => isTargetCell(bx, by, bz) ? state : null,
    })
  }
  if (state.kind === 'cactus') {
    return withWorld(() => false, {
      halfWidth: 0.1,
      halfHeight: 0.1,
      blockPropertiesAt: (bx, by, bz) => isTargetCell(bx, by, bz) ? propertiesFor('cactus') : propertiesFor('none'),
    })
  }
  const { blockType, values } = kernelShapeStateInput(state)
  const blockId = blockIdFor(blockType)
  const encodedState = unwrap(encodeBlockState(blockId, values))
  return resolveOptionsFromKernel({
    blockIdAt: (bx, by, bz) => isTargetCell(bx, by, bz) ? blockId : null,
    blockStateAt: (bx, by, bz) => isTargetCell(bx, by, bz) ? encodedState : undefined,
    halfWidth: BlockLength(0.1),
    halfHeight: HalfHeight(0.1),
  })
}

const stateShapeTuples = (state: BlockShapeStateInput): ReadonlyArray<BoxTuple> => {
  const options = optionsForShapeState(state, () => true)
  return tuplesOfAABBs(unwrap(blockShapesAtResult(options, 0, 0, 0)))
}

const K1_FACING_VALUES: ReadonlyArray<BlockFacing> = ['north', 'east', 'south', 'west']
const K1_STAIR_HALF_VALUES: ReadonlyArray<BlockHalf> = ['bottom', 'top']
const K1_DOOR_HALF_VALUES = ['upper', 'lower'] as const
const KERNEL_SNOW_LAYER_VALUES = [1, 2, 3, 4, 5, 6, 7, 8] as const satisfies ReadonlyArray<NonNullable<BlockStateValues['layers']>>
const K1_SLAB_TYPE_VALUES = ['bottom', 'top', 'double'] as const
const K1_STAIR_SHAPE_VALUES: ReadonlyArray<StairShape> = [
  'straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right',
]
const K1_CONNECTION_DIRECTION_VALUES = ['down', 'north', 'east', 'south', 'west', 'up'] as const
const K1_CONNECTION_VALUE_VALUES = [false, true, 'none', 'side', 'up'] as const
const K1_CONNECTION_BUILDERS: Readonly<Record<
  keyof BlockStateConnections,
  (value: BlockStateConnectionValue) => BlockStateConnections
>> = {
  down: (value) => ({ down: value }),
  north: (value) => ({ north: value }),
  east: (value) => ({ east: value }),
  south: (value) => ({ south: value }),
  west: (value) => ({ west: value }),
  up: (value) => ({ up: value }),
}
const stateWithConnection = (
  kind: 'fence' | 'wall',
  direction: keyof BlockStateConnections,
  value: BlockStateConnectionValue,
): BlockShapeStateInput => {
  const connections = K1_CONNECTION_BUILDERS[direction](value)
  if (kind === 'fence') return { kind: 'fence', connections }
  return { kind: 'wall', connections }
}
const K1_STAIRS_CANONICAL_SHAPES: Readonly<Record<StairShape, ReadonlyArray<BoxTuple>>> = {
  straight: [[0, 0, 0, 1, 0.5, 1], [0, 0.5, 0, 1, 1, 0.5]],
  inner_left: [[0, 0, 0, 1, 0.5, 1], [0, 0.5, 0, 1, 1, 0.5], [0, 0.5, 0, 0.5, 1, 1]],
  inner_right: [[0, 0, 0, 1, 0.5, 1], [0, 0.5, 0, 1, 1, 0.5], [0.5, 0.5, 0, 1, 1, 1]],
  outer_left: [[0, 0, 0, 1, 0.5, 1], [0, 0.5, 0, 0.5, 1, 0.5]],
  outer_right: [[0, 0, 0, 1, 0.5, 1], [0.5, 0.5, 0, 1, 1, 0.5]],
}

const rotateBox = (box: BoxTuple, facing: BlockFacing): BoxTuple => {
  const [minX, minY, minZ, maxX, maxY, maxZ] = box
  switch (facing) {
    case 'north': return box
    case 'east': return [1 - maxZ, minY, minX, 1 - minZ, maxY, maxX]
    case 'south': return [1 - maxX, minY, 1 - maxZ, 1 - minX, maxY, 1 - minZ]
    case 'west': return [minZ, minY, 1 - maxX, maxZ, maxY, 1 - minX]
    default: throw new Error('Unexpected block facing')
  }
}

const flipStairBox = (box: BoxTuple, half: 'bottom' | 'top'): BoxTuple => {
  if (half === 'bottom') return box
  const [minX, minY, minZ, maxX, maxY, maxZ] = box
  return [minX, 1 - maxY, minZ, maxX, 1 - minY, maxZ]
}

const expectedSlabShape = (state: Extract<BlockShapeStateInput, { kind: 'slab' }>): ReadonlyArray<BoxTuple> => {
  if (state.type === 'double') return [[0, 0, 0, 1, 1, 1]]
  return state.type === 'bottom' ? [[0, 0, 0, 1, 0.5, 1]] : [[0, 0.5, 0, 1, 1, 1]]
}

const expectedStairShape = (state: Extract<BlockShapeStateInput, { kind: 'stairs' }>): ReadonlyArray<BoxTuple> =>
  K1_STAIRS_CANONICAL_SHAPES[state.shape]
    .map((box) => rotateBox(flipStairBox(box, state.half), state.facing))

const expectedConnectedBox = (value: BlockStateConnectionValue | undefined, shape: BoxTuple): ReadonlyArray<BoxTuple> =>
  value === false || value === undefined || value === 'none' ? [] : [shape]

const expectedFenceShape = (state: Extract<BlockShapeStateInput, { kind: 'fence' }>): ReadonlyArray<BoxTuple> => {
  const connections = state.connections
  const post: BoxTuple = [6 / 16, 0, 6 / 16, 10 / 16, 24 / 16, 10 / 16]
  return [
    post,
    ...expectedConnectedBox(connections?.north, [6 / 16, 0, 0, 10 / 16, 24 / 16, 8 / 16]),
    ...expectedConnectedBox(connections?.south, [6 / 16, 0, 8 / 16, 10 / 16, 24 / 16, 1]),
    ...expectedConnectedBox(connections?.east, [8 / 16, 0, 6 / 16, 1, 24 / 16, 10 / 16]),
    ...expectedConnectedBox(connections?.west, [0, 0, 6 / 16, 8 / 16, 24 / 16, 10 / 16]),
  ]
}

const expectedWallShape = (state: Extract<BlockShapeStateInput, { kind: 'wall' }>): ReadonlyArray<BoxTuple> => {
  const connections = state.connections
  const armMin = 5 / 16
  const armMax = 11 / 16
  const armHeight = 24 / 16
  return [
    ...expectedConnectedBox(connections?.up, [4 / 16, 0, 4 / 16, 12 / 16, 24 / 16, 12 / 16]),
    ...expectedConnectedBox(connections?.north, [armMin, 0, 0, armMax, armHeight, armMax]),
    ...expectedConnectedBox(connections?.south, [armMin, 0, armMin, armMax, armHeight, 1]),
    ...expectedConnectedBox(connections?.east, [armMin, 0, armMin, 1, armHeight, armMax]),
    ...expectedConnectedBox(connections?.west, [0, 0, armMin, armMax, armHeight, armMax]),
  ]
}

const K1_DOOR_PANELS: Readonly<Record<BlockFacing, BoxTuple>> = {
  north: [0, 0, 0, 1, 1, 3 / 16],
  east: [13 / 16, 0, 0, 1, 1, 1],
  south: [0, 0, 13 / 16, 1, 1, 1],
  west: [0, 0, 0, 3 / 16, 1, 1],
}
const K1_OPPOSITE_FACING: Readonly<Record<BlockFacing, BlockFacing>> = {
  north: 'south', east: 'west', south: 'north', west: 'east',
}
const K1_OPEN_DOOR_EDGE: Readonly<Record<BlockFacing, Readonly<Record<'left' | 'right', BlockFacing>>>> = {
  north: { left: 'west', right: 'east' },
  east: { left: 'north', right: 'south' },
  south: { left: 'east', right: 'west' },
  west: { left: 'south', right: 'north' },
}
const K1_CLOSED_DOOR_EDGE: Readonly<Record<BlockFacing, BlockFacing>> = {
  north: 'south', east: 'west', south: 'north', west: 'east',
}

const expectedDoorShape = (state: Extract<BlockShapeStateInput, { kind: 'door' }>): ReadonlyArray<BoxTuple> => {
  const edge = state.open ? K1_OPEN_DOOR_EDGE[state.facing][state.hinge] : K1_CLOSED_DOOR_EDGE[state.facing]
  return [K1_DOOR_PANELS[edge]]
}

const expectedTrapdoorShape = (state: Extract<BlockShapeStateInput, { kind: 'trapdoor' }>): ReadonlyArray<BoxTuple> => {
  if (!state.open) {
    return [state.half === 'bottom' ? [0, 0, 0, 1, 3 / 16, 1] : [0, 13 / 16, 0, 1, 1, 1]]
  }
  return [K1_DOOR_PANELS[K1_OPPOSITE_FACING[state.facing]]]
}

const K1_BED_TOP: BoxTuple = [0, 3 / 16, 0, 1, 9 / 16, 1]
const K1_BED_LEGS: Readonly<Record<BlockFacing, ReadonlyArray<BoxTuple>>> = {
  north: [[0, 0, 0, 3 / 16, 3 / 16, 3 / 16], [13 / 16, 0, 0, 1, 3 / 16, 3 / 16]],
  east: [[13 / 16, 0, 0, 1, 3 / 16, 3 / 16], [13 / 16, 0, 13 / 16, 1, 3 / 16, 1]],
  south: [[0, 0, 13 / 16, 3 / 16, 3 / 16, 1], [13 / 16, 0, 13 / 16, 1, 3 / 16, 1]],
  west: [[0, 0, 0, 3 / 16, 3 / 16, 3 / 16], [0, 0, 13 / 16, 3 / 16, 3 / 16, 1]],
}

const expectedBedShape = (state: Extract<BlockShapeStateInput, { kind: 'bed' }>): ReadonlyArray<BoxTuple> => {
  const legsFacing = state.part === 'head' ? state.facing : K1_OPPOSITE_FACING[state.facing]
  return [K1_BED_TOP, ...K1_BED_LEGS[legsFacing]]
}

const expectedSnowShape = (state: Extract<BlockShapeStateInput, { kind: 'snow' }>): ReadonlyArray<BoxTuple> =>
  state.layers === 1 ? [[0, 0, 0, 1, 1, 1]] : [[0, 0, 0, 1, ((state.layers - 1) * 2) / 16, 1]]

const assertNeverShapeState = (state: never): never => {
  throw new Error(`Unexpected shape state: ${String(state)}`)
}

/** Expected geometry derived from the fixed test-owned K1 vocabulary, not the production lookup. */
const expectedShapeForState = (state: BlockShapeStateInput): ReadonlyArray<BoxTuple> => {
  switch (state.kind) {
    case 'slab':
      return expectedSlabShape(state)
    case 'stairs':
      return expectedStairShape(state)
    case 'fence':
      return expectedFenceShape(state)
    case 'wall':
      return expectedWallShape(state)
    case 'door':
      return expectedDoorShape(state)
    case 'trapdoor':
      return expectedTrapdoorShape(state)
    case 'bed':
      return expectedBedShape(state)
    case 'carpet':
      return [[0, 0, 0, 1, 1 / 16, 1]]
    case 'snow':
      return expectedSnowShape(state)
    case 'soulSand':
      return [[0, 0, 0, 1, 14 / 16, 1]]
    case 'cactus':
      return [[1 / 16, 0, 1 / 16, 15 / 16, 15 / 16, 15 / 16]]
    case 'pressurePlate':
      return [[1 / 16, 0, 1 / 16, 15 / 16, state.powered ? 0.5 / 16 : 1 / 16, 15 / 16]]
    default:
      return assertNeverShapeState(state)
  }
}

const SIMPLE_BLOCK_SHAPE_STATES: ReadonlyArray<BlockShapeStateInput> = [
    { kind: 'slab', type: 'bottom' },
    { kind: 'slab', type: 'top' },
    { kind: 'slab', type: 'double' },
    { kind: 'bed', facing: 'north', part: 'head' },
    { kind: 'carpet' },
    { kind: 'soulSand' },
    { kind: 'cactus' },
    { kind: 'pressurePlate', powered: false },
]
const connectionValueArbitrary = fc.constantFrom(...K1_CONNECTION_VALUE_VALUES)
const optionalConnectionArbitrary = fc.option(connectionValueArbitrary, { nil: undefined })
const blockStateConnectionsFromOptionalValues = (
  values: Readonly<Record<keyof BlockStateConnections, BlockStateConnectionValue | undefined>>,
): BlockStateConnections => ({
  ...(values.down === undefined ? {} : { down: values.down }),
  ...(values.north === undefined ? {} : { north: values.north }),
  ...(values.east === undefined ? {} : { east: values.east }),
  ...(values.south === undefined ? {} : { south: values.south }),
  ...(values.west === undefined ? {} : { west: values.west }),
  ...(values.up === undefined ? {} : { up: values.up }),
})
const optionalConnectionsArbitrary = fc.option(fc.record({
  down: optionalConnectionArbitrary,
  north: optionalConnectionArbitrary,
  east: optionalConnectionArbitrary,
  south: optionalConnectionArbitrary,
  west: optionalConnectionArbitrary,
  up: optionalConnectionArbitrary,
}), { nil: undefined }).map((connections) => connections === undefined
  ? undefined
  : blockStateConnectionsFromOptionalValues(connections))
const blockShapeStateArbitrary = fc.oneof(
  fc.constantFrom(...SIMPLE_BLOCK_SHAPE_STATES),
  fc.record({
    facing: fc.constantFrom(...K1_FACING_VALUES),
    half: fc.constantFrom(...K1_STAIR_HALF_VALUES),
    shape: fc.constantFrom(...K1_STAIR_SHAPE_VALUES),
  }).map(({ facing, half, shape }): BlockShapeStateInput => ({ kind: 'stairs', facing, half, shape })),
  optionalConnectionsArbitrary.map((connections): BlockShapeStateInput => ({
    kind: 'wall',
    ...(connections === undefined ? {} : { connections }),
  })),
  optionalConnectionsArbitrary.map((connections): BlockShapeStateInput => ({
    kind: 'fence',
    ...(connections === undefined ? {} : { connections }),
  })),
  fc.record({
    facing: fc.constantFrom(...K1_FACING_VALUES),
    half: fc.constantFrom(...K1_DOOR_HALF_VALUES),
    hinge: fc.constantFrom<'left' | 'right'>('left', 'right'),
    open: fc.boolean(),
  }).map((state): BlockShapeStateInput => ({ kind: 'door', ...state })),
  fc.record({
    facing: fc.constantFrom(...K1_FACING_VALUES),
    half: fc.constantFrom(...K1_STAIR_HALF_VALUES),
    open: fc.boolean(),
  }).map((state): BlockShapeStateInput => ({ kind: 'trapdoor', ...state })),
  fc.constantFrom(...KERNEL_SNOW_LAYER_VALUES).map((layers): BlockShapeStateInput => ({ kind: 'snow', layers })),
  fc.record({
    facing: fc.constantFrom(...K1_FACING_VALUES),
    part: fc.constantFrom<'head' | 'foot'>('head', 'foot'),
  }).map((state): BlockShapeStateInput => ({ kind: 'bed', ...state })),
  fc.boolean().map((powered): BlockShapeStateInput => ({ kind: 'pressurePlate', powered })),
)

const boxOf = (body: BodyInput, halfHeight = HALF_H, halfWidth = HALF_W) =>
  unwrap(entityAABB(bodyFrom(body).x, bodyFrom(body).y, bodyFrom(body).z, halfWidth, halfHeight))

/** Does the body overlap any block by more than the contact skin? */
const penetratesSomething = (body: BodyInput, isSolid: SolidPredicate): boolean => {
  const box = boxOf(body)
  // This property supplies full block cubes, so only cells spanned by the AABB can overlap it.
  for (let bx = Math.floor(box.minX); bx <= Math.floor(box.maxX); bx += 1) {
    for (let by = Math.floor(box.minY); by <= Math.floor(box.maxY); by += 1) {
      for (let bz = Math.floor(box.minZ); bz <= Math.floor(box.maxZ); bz += 1) {
        if (isSolid(bx, by, bz)) {
          const block: AABB = {
            minX: PositionAxis(bx),
            minY: PositionAxis(by),
            minZ: PositionAxis(bz),
            maxX: PositionAxis(bx + 1),
            maxY: PositionAxis(by + 1),
            maxZ: PositionAxis(bz + 1),
          }
          if (collidesWith(box, block)) {
            return true
          }
        }
      }
    }
  }
  return false
}

/** Kinetic plus gravitational potential energy, per unit mass. */
const energyOf = (body: BodyInput): number =>
  0.5 * (body.vx * body.vx + body.vy * body.vy + body.vz * body.vz) + Math.abs(GRAVITY_Y) * body.y

describe('sneak edge prevention', () => {
  const insideSupport = 0.75
  const outsideSupport = 1.25
  const supportLimit = 1
  const supported = (positionX: number, positionZ: number): boolean =>
    positionX <= supportLimit && positionZ <= supportLimit

  it('keeps movement on supported ground unchanged', () => {
      expect(
        clampSneakEdge(
          { x: insideSupport, z: insideSupport },
          { x: insideSupport, z: supportLimit },
          true,
          supported,
        ),
      ).toStrictEqual({
        x: insideSupport,
        z: supportLimit,
      })
  })

  it('clamps only the axis that would cross an unsupported edge', () => {
      expect(
        clampSneakEdge(
          { x: insideSupport, z: insideSupport },
          { x: outsideSupport, z: supportLimit },
          true,
          supported,
        ),
      ).toStrictEqual({
        x: insideSupport,
        z: supportLimit,
      })
  })

  it('clamps both axes when each independent move loses support', () => {
      expect(
        clampSneakEdge(
          { x: insideSupport, z: insideSupport },
          { x: outsideSupport, z: outsideSupport },
          true,
          supported,
        ),
      ).toStrictEqual({
        x: insideSupport,
        z: insideSupport,
      })
  })

  it('does not query support for an axis that did not move', () => {
      const queries: Array<readonly [number, number]> = []
      const result = clampSneakEdge(
        { x: insideSupport, z: insideSupport },
        { x: insideSupport, z: supportLimit },
        true,
        (positionX, positionZ) => {
          queries.push([positionX, positionZ])
          return true
        },
      )

      expect(result).toStrictEqual({ x: insideSupport, z: supportLimit })
      expect(queries).toStrictEqual([[insideSupport, supportLimit]])
  })

  it('does not query support when the player is not sneaking', () => {
    const next = { x: outsideSupport, z: outsideSupport }
    const hasGroundSupport = vi.fn(() => false)
    expect(clampSneakEdge(
      { x: insideSupport, z: insideSupport },
      next,
      false,
      hasGroundSupport,
    )).toStrictEqual(next)
    expect(hasGroundSupport).not.toHaveBeenCalled()
  })

  it('passes the 0.6-block vanilla step-down boundary to support checks', () => {
    const previous = { x: insideSupport, z: insideSupport }
    const next = { x: supportLimit, z: insideSupport }
    const exactBoundary = clampSneakEdge(
      previous,
      next,
      true,
      (_x, _z, maxStepDown) => maxStepDown >= 0.6,
    )
    const justOutside = clampSneakEdge(
      previous,
      next,
      true,
      (_x, _z, maxStepDown) => maxStepDown >= 0.60001,
    )

    expect(SNEAK_EDGE_STEP_HEIGHT).toBe(0.6)
    expect(exactBoundary).toStrictEqual(next)
    expect(justOutside).toStrictEqual(previous)
  })

  it('chooses a supported axis when a diagonal destination loses support', () => {
    const previous = { x: insideSupport, z: insideSupport }
    const next = { x: supportLimit, z: supportLimit }
    const result = clampSneakEdge(previous, next, true, (x, z) =>
      (x === supportLimit && z === insideSupport) || (x === insideSupport && z === supportLimit),
    )

    expect(result).toStrictEqual({ x: supportLimit, z: insideSupport })
  })

  it('stops an integrated crouching player before the ground edge', () => {
    const options = withWorld((bx, by) => bx === 0 && by === 0, { sneaking: true })
    const walking = standingOn(0, { x: 0.5, vx: 20 })
    expect(options.sneaking).toBe(true)
    expect(unwrap(isSupportedResult(options, boxOf(walking)))).toBe(true)

    const stepped = stepBody(walking, DT, options, { gravityY: 0 })

    expect(stepped.body.x).toBe(walking.x)
    expect(stepped.body.vx).toBe(0)
    expect(stepped.isGrounded).toBe(true)
  })

  it('keeps moving while crouching when support continues under the destination', () => {
    const options = withWorld((_bx, by) => by === 0, { sneaking: true })
    const walking = standingOn(0, { x: 0.5, vx: 1 })

    const stepped = stepBody(walking, DT, options, { gravityY: 0 })

    expect(stepped.body.x).toBeGreaterThan(walking.x)
    expect(stepped.body.vx).toBe(1)
  })

  it('stops Z velocity when crouching would leave the side of a platform', () => {
    const options = withWorld((_bx, by, bz) => by === 0 && bz === 0, { sneaking: true })
    const walking = standingOn(0, { z: 0.5, vz: 20 })

    const stepped = stepBody(walking, DT, options, { gravityY: 0 })

    expect(stepped.body.z).toBe(walking.z)
    expect(stepped.body.vz).toBe(0)
  })

  it('does not clamp a crouching body that was already airborne', () => {
    const options = withWorld((bx, by) => bx === 0 && by === 0, { sneaking: true })
    const airborne = standingOn(0, { x: 0.5, y: Number(restingCentre(0)) + 1, vx: 20 })

    const stepped = stepBody(airborne, DT, options, { gravityY: 0 })

    expect(stepped.body.x).toBeGreaterThan(airborne.x)
  })

  describe('within a step above the ground', () => {
    const SNEAK_SPEED = 1.3
    const STONE_EDGE = 1 + Number(HALF_W)
    const plateOnOneStone = withWorld(() => false, {
      sneaking: true,
      blockShapeAt: (bx, by, bz) => {
        if (bx !== 0 || bz !== 0) return null
        if (by === 1) return PRESSURE_PLATE_SHAPE
        return by === 0 ? FULL_BLOCK_SHAPE : null
      },
    })
    const oneStone = withWorld((bx, by, bz) => bx === 0 && by === 0 && bz === 0, { sneaking: true })
    /** A sneaking step towards +x from just inside the edge of the stone, with the feet `above` its top. */
    const stepAtTheEdge = (above: number, vy: number) => stepBody(
      standingOn(0, { x: STONE_EDGE - 0.01, y: Number(restingCentre(0)) + above, vx: SNEAK_SPEED, vy }),
      DT,
      oneStone,
    ).body

    it.each([0.505, 0.515, 0.525, 0.535, 0.545, 0.555, 0.565])(
      'steps down from a pressure plate and stops at the edge of the stone under it, from x = %d',
      (x) => {
        let body: Body = standingOn(0, { x, y: Number(restingCentre(0)) + Number(PRESSURE_PLATE_SHAPE.maxY) })
        let lowest = Number(body.y)
        for (let tick = 0; tick < 60; tick += 1) {
          body = stepBody({ ...body, vx: SNEAK_SPEED }, DT, plateOnOneStone).body
          lowest = Math.min(lowest, body.y)
        }

        expect(lowest).toBeCloseTo(restingCentre(0), 6)
        expect(body.x).toBeLessThanOrEqual(STONE_EDGE)
        expect(body.x).toBeGreaterThan(STONE_EDGE - SNEAK_SPEED * DT)
      },
    )

    it.each([
      { above: 0.05, vy: 0, held: true, name: 'a fall that has just begun' },
      { above: 0.59, vy: 0, held: true, name: 'a fall that begins just within a step' },
      { above: 0.61, vy: 0, held: false, name: 'a fall that begins above a step' },
      { above: 0.3, vy: -2, held: true, name: 'a fall that began within a step' },
      { above: 0.3, vy: -3, held: false, name: 'a fall that began above a step' },
      { above: 0.3, vy: 1, held: false, name: 'a jump on its way up' },
    ])('holds $name: $held', ({ above, vy, held }) => {
      const before = STONE_EDGE - 0.01
      const { x } = stepAtTheEdge(above, vy)
      if (held) expect(x).toBe(before)
      else expect(x).toBeGreaterThan(STONE_EDGE)
    })
  })

  it('propagates support lookup failures and rejects invalid sneaking options', () => {
    const invalidBlockId = BlockId.result(Number.NaN)
    if (Result.isSuccess(invalidBlockId)) throw new Error('Expected an invalid block ID')
    const lookupFailure: ResolveOptions = {
      halfWidth: BlockLength(Number(HALF_W)),
      halfHeight: HALF_H,
      environment: EMPTY_ENVIRONMENT,
      blockPropertiesAt: () => Result.fail(invalidBlockId.failure),
      sneaking: true,
    }
    expect(Result.isFailure(stepBodyResult(bodyFrom(standingOn(0)), DT, lookupFailure))).toBe(true)

    const invalidOptions = withWorld(() => false, { sneaking: true })
    Object.defineProperty(invalidOptions, 'sneaking', { value: 'sometimes' })
    expect(Result.isFailure(resolveBodyResult(bodyFrom(standingOn(0)), DT, invalidOptions))).toBe(true)
  })

  it('rejects NaN and negative maximum step-down support queries', () => {
    const options = withWorld(() => false)
    const positionX = PositionAxis(0.5)
    const positionZ = PositionAxis(0.5)
    const feetY = PositionAxis(1)

    expect(Result.isFailure(Reflect.apply(
      hasGroundSupportWithinStepResult,
      undefined,
      [options, positionX, positionZ, feetY, Number.NaN],
    ))).toBe(true)
    expect(Result.isFailure(Reflect.apply(
      hasGroundSupportWithinStepResult,
      undefined,
      [options, positionX, positionZ, feetY, -0.1],
    ))).toBe(true)
  })
})

describe('kernel state-specific collision shapes', () => {
  it('uses kernel state definitions for the geometry-specific subsets', () => {
    const definitionFor = (blockType: BlockType) => unwrap(blockStateDefinitionOf(blockIdFor(blockType)))
    expect(definitionFor('stone_slab').slots.map((slot) => slot.property)).toEqual(['type', 'waterlogged'])
    expect(definitionFor('oak_stairs').slots.map((slot) => slot.property)).toEqual([
      'facing', 'half', 'shape', 'waterlogged',
    ])
    expect(definitionFor('door').slots.map((slot) => slot.property)).toEqual([
      'facing', 'half', 'hinge', 'open', 'powered',
    ])
    expect(definitionFor('door_open').blockType).toBe('door_open')
    expect(definitionFor('bed').slots.map((slot) => slot.property)).toEqual(['facing', 'occupied', 'part'])
    expect(definitionFor('snow').slots.map((slot) => slot.property)).toEqual(['layers'])
    expect(definitionFor('pressure_plate').slots.map((slot) => slot.property)).toEqual(['powered'])

    for (const type of K1_SLAB_TYPE_VALUES) {
      const state: BlockShapeStateInput = { kind: 'slab', type }
      expect(stateShapeTuples(state)).toEqual(expectedShapeForState(state))
    }
    for (const shape of K1_STAIR_SHAPE_VALUES) {
      const state: BlockShapeStateInput = { kind: 'stairs', facing: 'north', half: 'bottom', shape }
      expect(stateShapeTuples(state)).toEqual(expectedShapeForState(state))
    }
    for (const half of K1_DOOR_HALF_VALUES) {
      const state: BlockShapeStateInput = { kind: 'door', facing: 'north', half, hinge: 'left', open: false }
      expect(stateShapeTuples(state)).toEqual(expectedShapeForState(state))
    }
    for (const direction of K1_CONNECTION_DIRECTION_VALUES) {
      for (const value of K1_CONNECTION_VALUE_VALUES) {
        for (const kind of ['fence', 'wall'] as const) {
          const state = stateWithConnection(kind, direction, value)
          expect(stateShapeTuples(state)).toEqual(expectedShapeForState(state))
        }
      }
    }

    expect(Result.isFailure(encodeBlockState(blockIdFor('stone_slab'), { type: 'single' }))).toBe(true)
    expect(Result.isFailure(encodeBlockState(blockIdFor('oak_stairs'), { facing: 'up' }))).toBe(true)
    expect(Result.isFailure(encodeBlockState(blockIdFor('oak_stairs'), { shape: 'innerLeft' }))).toBe(true)
    expect(Result.isFailure(encodeBlockState(blockIdFor('oak_stairs'), { shape: 'ascending_east' }))).toBe(true)
    expect(Result.isFailure(encodeBlockState(blockIdFor('door'), { half: 'bottom' }))).toBe(true)
    expect(Result.isFailure(blockShapeForCustomState({ kind: 'wall', connections: { north: 'low' } }))).toBe(true)
    expect(kernelStateShapeTuples('purpur_slab', { type: 'top' })).toEqual([[0, 0.5, 0, 1, 1, 1]])
    expect(kernelStateShapeTuples('purpur_stairs', {
      facing: 'east', half: 'top', shape: 'outer_left',
    })).toEqual(expectedStairShape({ kind: 'stairs', facing: 'east', half: 'top', shape: 'outer_left' }))
  })

  it('matches exact block-pixel heights and rejects invalid snow layers', () => {
    const full = [[0, 0, 0, 1, 1, 1]]
    expect(stateShapeTuples({ kind: 'slab', type: 'bottom' })).toEqual([[0, 0, 0, 1, 0.5, 1]])
    expect(stateShapeTuples({ kind: 'slab', type: 'top' })).toEqual([[0, 0.5, 0, 1, 1, 1]])
    expect(stateShapeTuples({ kind: 'slab', type: 'double' })).toEqual(full)
    expect(stateShapeTuples({ kind: 'bed', facing: 'north', part: 'head' })).toEqual([
      [0, 3 / 16, 0, 1, 9 / 16, 1],
      [0, 0, 0, 3 / 16, 3 / 16, 3 / 16],
      [13 / 16, 0, 0, 1, 3 / 16, 3 / 16],
    ])
    expect(stateShapeTuples({ kind: 'carpet' })).toEqual([[0, 0, 0, 1, 1 / 16, 1]])
    expect(stateShapeTuples({ kind: 'soulSand' })).toEqual([[0, 0, 0, 1, 14 / 16, 1]])
    expect(stateShapeTuples({ kind: 'cactus' })).toEqual([[1 / 16, 0, 1 / 16, 15 / 16, 15 / 16, 15 / 16]])
    expect(stateShapeTuples({ kind: 'pressurePlate', powered: false })).toEqual([[1 / 16, 0, 1 / 16, 15 / 16, 1 / 16, 15 / 16]])
    expect(stateShapeTuples({ kind: 'pressurePlate', powered: true })).toEqual([[1 / 16, 0, 1 / 16, 15 / 16, 0.5 / 16, 15 / 16]])
    for (const layers of KERNEL_SNOW_LAYER_VALUES) {
      const expectedHeight = (2 * layers - 2) / 16
      expect(stateShapeTuples({ kind: 'snow', layers })).toEqual(
        layers === 1 ? full : [[0, 0, 0, 1, expectedHeight, 1]],
      )
    }
    for (const layers of [0, 9, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalid = encodeBlockState(blockIdFor('snow'), { layers })
      expect(Result.isFailure(invalid)).toBe(true)
      if (Result.isFailure(invalid)) {
        expect(invalid.failure).toMatchObject({ _tag: 'BlockStateCodecFailure' })
      }
    }
    expect(Result.isFailure(blockShapeForCustomState(null))).toBe(true)
    expect(Result.isFailure(blockShapeForCustomState({ kind: 'unknown' }))).toBe(true)
    let kindReads = 0
    const changingKind = new Proxy({}, {
      get: (_target, property) => {
        if (property === 'kind') {
          kindReads += 1
          return kindReads === 1 ? 'fence' : 'unknown'
        }
        return undefined
      },
    })
    expect(Result.isFailure(blockShapeForCustomState(changingKind))).toBe(true)
    expect(Result.isFailure(encodeBlockState(blockIdFor('pressure_plate'), { pressed: false }))).toBe(true)
    expect(unwrap(blockShapeLookupResult(Result.succeed(CACTUS_SHAPE)))).toBe(CACTUS_SHAPE)
  })

  it('keeps direct first-layer snow geometry empty', () => {
    expect(blockShapeForKernelState('snow', { layers: 1 })).toBeNull()
  })

  it.each(['omitted', 'zero'] as const)('uses static snow geometry when the stored code is %s', (stored) => {
    const snowId = blockIdFor('snow')
    const zero = unwrap(encodeBlockState(snowId, { layers: 1 }))
    expect(Number(zero)).toBe(0)
    const options = withWorld(() => true, {
      blockIdAt: () => snowId,
      blockStateAt: () => stored === 'zero' ? zero : undefined,
    })
    expect(tuplesOfAABBs(unwrap(blockShapesAtResult(options, 0, 0, 0)))).toEqual([[0, 0, 0, 1, 1, 1]])
  })

  it('uses the supplied static fallback for zero snow and preserves an override', () => {
    const snowId = blockIdFor('snow')
    const zero = unwrap(encodeBlockState(snowId, { layers: 1 }))
    const options = withWorld(() => false, {
      blockIdAt: () => snowId,
      blockStateAt: () => zero,
    })
    expect(unwrap(blockShapesAtResult(options, 0, 0, 0))).toEqual([])
    expect(unwrap(blockShapesAtResult({ ...options, blockShapeAt: () => FULL_BLOCK_SHAPE }, 0, 0, 0)))
      .toEqual([FULL_BLOCK_SHAPE])
  })

  it('uses kernel defaults only for an omitted state and fails closed at state boundaries', () => {
    const slabId = blockIdFor('stone_slab')
    const encodedState = unwrap(encodeBlockState(slabId, { type: 'top' }))
    const defaultOptions = resolveOptionsFromKernel({
      blockIdAt: () => slabId,
      blockStateAt: () => undefined,
      halfWidth: BlockLength(0.1),
      halfHeight: HalfHeight(0.1),
    })
    const legacyOptions = resolveOptionsFromKernel({
      blockIdAt: () => slabId,
      halfWidth: BlockLength(0.1),
      halfHeight: HalfHeight(0.1),
    })
    const defaultShape = unwrap(blockShapesAtResult(defaultOptions, 0, 0, 0))
    const legacyShape = unwrap(blockShapesAtResult(legacyOptions, 0, 0, 0))
    expect(tuplesOfAABBs(defaultShape)).toEqual([[0, 0, 0, 1, 0.5, 1]])
    expect(defaultShape).toEqual(legacyShape)

    const stoneId = blockIdFor('stone')
    const staticStateOptions = resolveOptionsFromKernel({
      blockIdAt: () => stoneId,
      blockStateAt: () => undefined,
      halfWidth: BlockLength(0.1),
      halfHeight: HalfHeight(0.1),
    })
    expect(tuplesOfAABBs(unwrap(blockShapesAtResult(staticStateOptions, 0, 0, 0)))).toEqual([
      [0, 0, 0, 1, 1, 1],
    ])

    expect(kernelStateShapeTuples('bookshelf')).toEqual([[0, 0, 0, 1, 1, 1]])

    const invalidEncoded = withWorld(() => false, {
      blockIdAt: () => slabId,
      // @ts-expect-error Malformed untrusted value must fail at the state codec boundary.
      blockStateAt: () => Number.NaN,
    })
    const invalidResult = blockShapesAtResult(invalidEncoded, 0, 0, 0)
    expect(Result.isFailure(invalidResult)).toBe(true)
    if (Result.isFailure(invalidResult)) {
      expect(invalidResult.failure).toMatchObject({
        _tag: 'BlockStateCodecFailure',
        reason: 'invalid-encoded-value',
      })
    }

    const reservedEncoded = withWorld(() => false, {
      blockIdAt: () => slabId,
      // @ts-expect-error Reserved encoded value must fail at the state codec boundary.
      blockStateAt: () => 0xffff_ffff,
    })
    const reservedResult = blockShapesAtResult(reservedEncoded, 0, 0, 0)
    expect(Result.isFailure(reservedResult)).toBe(true)
    if (Result.isFailure(reservedResult)) {
      expect(reservedResult.failure).toMatchObject({
        _tag: 'BlockStateCodecFailure',
        reason: 'reserved-code',
      })
    }

    const suppliedWithoutId = withWorld(() => false, {
      blockIdAt: () => null,
      blockStateAt: () => unwrap(encodeBlockState(slabId, { type: 'top' })),
    })
    const missingIdResult = blockShapesAtResult(suppliedWithoutId, 0, 0, 0)
    expect(Result.isFailure(missingIdResult)).toBe(true)
    if (Result.isFailure(missingIdResult)) {
      expect(missingIdResult.failure).toMatchObject({
        _tag: 'BlockStateLookupFailure',
        reason: 'missing-block-id',
      })
    }

    const missingCallbackId = withWorld(() => false, {
      blockStateAt: () => undefined,
    })
    expect(Result.isFailure(blockShapesAtResult(missingCallbackId, 0, 0, 0))).toBe(true)

    const invalidBlockId = withWorld(() => false, {
      blockIdAt: () => Number.NaN,
      blockStateAt: () => undefined,
    })
    expect(Result.isFailure(blockShapesAtResult(invalidBlockId, 0, 0, 0))).toBe(true)

    expect(Result.isFailure(kernelBlockStateForCell(undefined, undefined))).toBe(true)
    expect(kernelBlockStateForCell(null, undefined)).toEqual(Result.succeed(null))
    expect(Result.isFailure(kernelBlockStateForCell(null, encodedState))).toBe(true)
    expect(kernelBlockStateForCell(AIR_BLOCK_ID, undefined)).toEqual(Result.succeed(null))
    expect(Result.isFailure(kernelBlockStateForCell(AIR_BLOCK_ID, encodedState))).toBe(true)
    expect(Result.isFailure(kernelBlockStateForCell(Number.NaN, undefined))).toBe(true)
    expect(Result.isFailure(kernelBlockStateForCell('not-a-block-id', undefined))).toBe(true)
    expect(Result.isFailure(kernelBlockStateForCell(BlockId(255), undefined))).toBe(true)
  })

  it('selects vanilla Java 26.3 geometry for the remaining kernel states', () => {
    const fullBlock: BoxTuple = [0, 0, 0, 1, 1, 1]
    const extendedPiston: Readonly<Record<BlockStateFacing, BoxTuple>> = {
      north: [0, 0, 4 / 16, 1, 1, 1],
      east: [0, 0, 0, 12 / 16, 1, 1],
      south: [0, 0, 0, 1, 1, 12 / 16],
      west: [4 / 16, 0, 0, 1, 1, 1],
      up: [0, 0, 0, 1, 12 / 16, 1],
      down: [0, 4 / 16, 0, 1, 1, 1],
    }
    const ladders: Readonly<Record<BlockFacing, BoxTuple>> = {
      north: [0, 0, 13 / 16, 1, 1, 1],
      south: [0, 0, 0, 1, 1, 3 / 16],
      west: [13 / 16, 0, 0, 1, 1, 1],
      east: [0, 0, 0, 3 / 16, 1, 1],
    }
    const amethystClusters: Readonly<Record<BlockStateFacing, BoxTuple>> = {
      north: [3 / 16, 3 / 16, 9 / 16, 13 / 16, 13 / 16, 1],
      east: [0, 3 / 16, 3 / 16, 7 / 16, 13 / 16, 13 / 16],
      south: [3 / 16, 3 / 16, 0, 13 / 16, 13 / 16, 7 / 16],
      west: [9 / 16, 3 / 16, 3 / 16, 1, 13 / 16, 13 / 16],
      up: [3 / 16, 0, 3 / 16, 13 / 16, 7 / 16, 13 / 16],
      down: [3 / 16, 9 / 16, 3 / 16, 13 / 16, 1, 13 / 16],
    }

    for (const facing of SIX_WAY_FACINGS) {
      expect(kernelStateShapeTuples('piston', { facing, extended: false })).toEqual([fullBlock])
      expect(kernelStateShapeTuples('piston', { facing, extended: true })).toEqual([extendedPiston[facing]])
      expect(kernelStateShapeTuples('sticky_piston', { facing, extended: false })).toEqual([fullBlock])
      expect(kernelStateShapeTuples('sticky_piston', { facing, extended: true })).toEqual([extendedPiston[facing]])
      expect(kernelStateShapeTuples('amethyst_cluster', { facing })).toEqual([amethystClusters[facing]])
      expect(kernelStateShapeTuples('amethyst_cluster', { facing, waterlogged: true })).toEqual([amethystClusters[facing]])
      const rod: Readonly<Record<'x' | 'y' | 'z', BoxTuple>> = {
        x: [0, 3 / 8, 3 / 8, 1, 5 / 8, 5 / 8],
        y: [3 / 8, 0, 3 / 8, 5 / 8, 1, 5 / 8],
        z: [3 / 8, 3 / 8, 0, 5 / 8, 5 / 8, 1],
      }
      let axis: 'x' | 'y' | 'z' = 'z'
      if (facing === 'east' || facing === 'west') {
        axis = 'x'
      } else if (facing === 'up' || facing === 'down') {
        axis = 'y'
      }
      expect(kernelStateShapeTuples('end_rod', { facing })).toEqual([rod[axis]])
    }
    for (const facing of HORIZONTAL_FACINGS) {
      expect(kernelStateShapeTuples('redstone_wall_torch', { facing, lit: false })).toEqual([])
      expect(kernelStateShapeTuples('redstone_wall_torch', { facing, lit: true })).toEqual([])
      expect(kernelStateShapeTuples('ladder', { facing })).toEqual([ladders[facing]])
      expect(kernelStateShapeTuples('ladder', { facing, waterlogged: true })).toEqual([ladders[facing]])
    }
    expect(kernelStateShapeTuples('torch')).toEqual([])
    expect(kernelStateShapeTuples('redstone_torch', { lit: false })).toEqual([])
    expect(kernelStateShapeTuples('redstone_torch', { lit: true })).toEqual([])
  })

  it('selects the hopper boxes from facing state values', () => {
    const hopperSideTop: ReadonlyArray<BoxTuple> = [
      [0, 5 / 8, 0, 1 / 4, 11 / 16, 1],
      [1 / 4, 5 / 8, 0, 1, 11 / 16, 1 / 4],
      [1 / 4, 5 / 8, 3 / 4, 1, 11 / 16, 1],
      [3 / 4, 5 / 8, 1 / 4, 1, 11 / 16, 3 / 4],
      [0, 11 / 16, 0, 1 / 8, 1, 1],
      [1 / 8, 11 / 16, 0, 1, 1, 1 / 8],
      [1 / 8, 11 / 16, 7 / 8, 1, 1, 1],
      [7 / 8, 11 / 16, 1 / 8, 1, 1, 7 / 8],
    ]
    const hopperDown: ReadonlyArray<BoxTuple> = [
      [3 / 8, 0, 3 / 8, 5 / 8, 11 / 16, 5 / 8],
      [1 / 4, 1 / 4, 1 / 4, 3 / 8, 11 / 16, 3 / 4],
      [3 / 8, 1 / 4, 1 / 4, 3 / 4, 11 / 16, 3 / 8],
      [3 / 8, 1 / 4, 5 / 8, 3 / 4, 11 / 16, 3 / 4],
      [5 / 8, 1 / 4, 3 / 8, 3 / 4, 11 / 16, 5 / 8],
      [0, 5 / 8, 0, 1 / 4, 11 / 16, 1],
      [1 / 4, 5 / 8, 0, 1, 11 / 16, 1 / 4],
      [1 / 4, 5 / 8, 3 / 4, 1, 11 / 16, 1],
      [3 / 4, 5 / 8, 1 / 4, 1, 11 / 16, 3 / 4],
      ...hopperSideTop.slice(4),
    ]
    const hopperFacing: Readonly<Record<Exclude<BlockStateFacing, 'up'>, ReadonlyArray<BoxTuple>>> = {
      down: hopperDown,
      north: [
        [1 / 4, 1 / 4, 1 / 4, 3 / 4, 11 / 16, 3 / 4],
        [3 / 8, 1 / 4, 0, 5 / 8, 1 / 2, 1 / 4],
        ...hopperSideTop,
      ],
      south: [
        [1 / 4, 1 / 4, 1 / 4, 3 / 4, 11 / 16, 3 / 4],
        [3 / 8, 1 / 4, 3 / 4, 5 / 8, 1 / 2, 1],
        ...hopperSideTop,
      ],
      west: [
        [0, 1 / 4, 3 / 8, 3 / 4, 1 / 2, 5 / 8],
        [1 / 4, 1 / 4, 1 / 4, 3 / 4, 11 / 16, 3 / 8],
        [1 / 4, 1 / 4, 5 / 8, 3 / 4, 11 / 16, 3 / 4],
        [1 / 4, 1 / 2, 3 / 8, 3 / 4, 11 / 16, 5 / 8],
        ...hopperSideTop,
      ],
      east: [
        [1 / 4, 1 / 4, 1 / 4, 3 / 4, 11 / 16, 3 / 4],
        [3 / 4, 1 / 4, 3 / 8, 1, 1 / 2, 5 / 8],
        ...hopperSideTop,
      ],
    }
    for (const facing of ['down', 'north', 'south', 'west', 'east'] as const) {
      expect(sortedBoxTuples(kernelStateShapeTuples('hopper', { facing }))).toEqual(sortedBoxTuples(hopperFacing[facing]))
      expect(sortedBoxTuples(kernelStateShapeTuples('hopper', { facing, enabled: false }))).toEqual(sortedBoxTuples(hopperFacing[facing]))
    }

    const pistonHead = (facing: BlockStateFacing, short: boolean): ReadonlyArray<BoxTuple> => {
      const end = short ? 1 : 5 / 4
      const start = short ? 0 : -1 / 4
      switch (facing) {
        case 'north': return [[0, 0, 0, 1, 1, 1 / 4], [3 / 8, 3 / 8, 1 / 4, 5 / 8, 5 / 8, end]]
        case 'east': return [[3 / 4, 0, 0, 1, 1, 1], [start, 3 / 8, 3 / 8, 3 / 4, 5 / 8, 5 / 8]]
        case 'south': return [[0, 0, 3 / 4, 1, 1, 1], [3 / 8, 3 / 8, start, 5 / 8, 5 / 8, 3 / 4]]
        case 'west': return [[0, 0, 0, 1 / 4, 1, 1], [1 / 4, 3 / 8, 3 / 8, end, 5 / 8, 5 / 8]]
        case 'up': return [[0, 3 / 4, 0, 1, 1, 1], [3 / 8, start, 3 / 8, 5 / 8, 3 / 4, 5 / 8]]
        case 'down': return [[0, 0, 0, 1, 1 / 4, 1], [3 / 8, 1 / 4, 3 / 8, 5 / 8, end, 5 / 8]]
        default: throw new Error('Unexpected piston head facing')
      }
    }
    for (const facing of SIX_WAY_FACINGS) {
      for (const short of [false, true]) {
        for (const type of ['normal', 'sticky'] as const) {
          expect(kernelStateShapeTuples('piston_head', { facing, short, type })).toEqual(pistonHead(facing, short))
        }
      }
    }
  })

  it('selects chest halves and anvil axes from state values', () => {
    const chestBoxes: Readonly<Record<BlockFacing, Readonly<Record<'single' | 'left' | 'right', BoxTuple>>>> = {
      north: {
        single: [1 / 16, 0, 1 / 16, 15 / 16, 7 / 8, 15 / 16],
        left: [1 / 16, 0, 1 / 16, 1, 7 / 8, 15 / 16],
        right: [0, 0, 1 / 16, 15 / 16, 7 / 8, 15 / 16],
      },
      south: {
        single: [1 / 16, 0, 1 / 16, 15 / 16, 7 / 8, 15 / 16],
        left: [0, 0, 1 / 16, 15 / 16, 7 / 8, 15 / 16],
        right: [1 / 16, 0, 1 / 16, 1, 7 / 8, 15 / 16],
      },
      west: {
        single: [1 / 16, 0, 1 / 16, 15 / 16, 7 / 8, 15 / 16],
        left: [1 / 16, 0, 0, 15 / 16, 7 / 8, 15 / 16],
        right: [1 / 16, 0, 1 / 16, 15 / 16, 7 / 8, 1],
      },
      east: {
        single: [1 / 16, 0, 1 / 16, 15 / 16, 7 / 8, 15 / 16],
        left: [1 / 16, 0, 1 / 16, 15 / 16, 7 / 8, 1],
        right: [1 / 16, 0, 0, 15 / 16, 7 / 8, 15 / 16],
      },
    }
    for (const facing of HORIZONTAL_FACINGS) {
      for (const type of ['single', 'left', 'right'] as const) {
        expect(kernelStateShapeTuples('chest', { facing, type })).toEqual([chestBoxes[facing][type]])
        expect(kernelStateShapeTuples('chest', { facing, type, waterlogged: true })).toEqual([chestBoxes[facing][type]])
      }
    }

    const anvilNorthSouth: ReadonlyArray<BoxTuple> = [
      [1 / 8, 0, 1 / 8, 7 / 8, 1 / 4, 7 / 8],
      [1 / 4, 1 / 4, 3 / 16, 3 / 4, 5 / 16, 13 / 16],
      [3 / 8, 5 / 16, 1 / 4, 5 / 8, 1, 3 / 4],
      [3 / 16, 5 / 8, 0, 6 / 16, 1, 1],
      [3 / 8, 5 / 8, 0, 13 / 16, 1, 1 / 4],
      [3 / 8, 5 / 8, 3 / 4, 13 / 16, 1, 1],
      [5 / 8, 5 / 8, 1 / 4, 13 / 16, 1, 3 / 4],
    ]
    const occupancy = (boxes: ReadonlyArray<BoxTuple>) => chorusOccupiedSixteenths(boxes)
    for (const facing of HORIZONTAL_FACINGS) {
      const expected = facing === 'north' || facing === 'south'
        ? anvilNorthSouth
        : anvilNorthSouth.map((box) => rotateBox(box, 'east'))
      expect(occupancy(kernelStateShapeTuples('anvil', { facing }))).toBe(occupancy(expected))
    }
  })

  it('matches chorus plant collision coverage for each connection combination', () => {
    const connectionStateRadix = 2
    const connectionStateCount = 64
    for (let mask = 0; mask < connectionStateCount; mask += 1) {
      const connectionIsSet = (index: number): boolean =>
        Math.floor(mask / connectionStateRadix ** index) % connectionStateRadix === 1
      const connections = {
        down: connectionIsSet(0),
        east: connectionIsSet(1),
        north: connectionIsSet(2),
        south: connectionIsSet(3),
        up: connectionIsSet(4),
        west: connectionIsSet(5),
      }
      const { down, east, north, south, up, west } = connections
      const expectedBoxes: Array<BoxTuple> = [[
        3 / 16, down ? 0 : 3 / 16, 3 / 16,
        13 / 16, up ? 1 : 13 / 16, 13 / 16,
      ]]
      if (north) expectedBoxes.push([3 / 16, 3 / 16, 0, 13 / 16, 13 / 16, 3 / 16])
      if (east) expectedBoxes.push([13 / 16, 3 / 16, 3 / 16, 1, 13 / 16, 13 / 16])
      if (south) expectedBoxes.push([3 / 16, 3 / 16, 13 / 16, 13 / 16, 13 / 16, 1])
      if (west) expectedBoxes.push([0, 3 / 16, 3 / 16, 3 / 16, 13 / 16, 13 / 16])
      const actual = kernelStateShapeTuples('chorus_plant', { connections })
      expect(chorusOccupiedSixteenths(actual)).toBe(chorusOccupiedSixteenths(expectedBoxes))
    }
  })

  it('keeps ladder collision and climbable sampling on the same facing state', () => {
    const ladderId = blockIdFor('ladder')
    const northLadder = unwrap(encodeBlockState(ladderId, { facing: 'north' }))
    const shapeOptions = resolveOptionsFromKernel({
      blockIdAt: () => ladderId,
      blockStateAt: () => northLadder,
      halfWidth: BlockLength(0.1),
      halfHeight: HalfHeight(0.1),
    })
    const ladderShape = unwrap(blockShapesAtResult(shapeOptions, 0, 0, 0))
    const climbingBody = localShape({
      minX: 1 / 4, minY: 1 / 4, minZ: 7 / 8,
      maxX: 3 / 4, maxY: 3 / 4, maxZ: 15 / 16,
    })
    expect(tuplesOfAABBs(ladderShape)).toEqual([[0, 0, 13 / 16, 1, 1, 1]])
    expect(ladderShape.some((shape) => collidesWith(climbingBody, shape))).toBe(true)

    const ladderSample = sampleOf('ladder')
    const environment: BlockEnvironment = {
      blockAt: () => Result.succeed(ladderSample),
      blockIdAt: () => ladderId,
      blockStateAt: () => northLadder,
    }
    expect(unwrap(sampleBlockHazards(climbingBody, environment))).toMatchObject({
      climbable: true,
      suffocating: false,
    })
  })

  it('leaves kernel states without a PH1 mapping to the static collision shape', () => {
    const stoneState = unwrap(kernelBlockStateForCell(blockIdFor('stone'), undefined))
    if (stoneState === null) throw new Error('Expected the stone default state')
    const incompleteState = stoneState.values
    expect(blockShapeForKernelState('stone_slab', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('oak_stairs', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('door', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('bed', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('snow', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('pressure_plate', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('piston', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('ladder', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('amethyst_cluster', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('hopper', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('piston_head', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('chorus_plant', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('end_rod', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('chest', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('chest', { ...incompleteState, facing: 'north' })).toBeUndefined()
    expect(blockShapeForKernelState('anvil', incompleteState)).toBeUndefined()
    expect(blockShapeForKernelState('stone', incompleteState)).toBeUndefined()
    expect(kernelStateShapeTuples('stone_slab', { type: 'top' })).toEqual([[0, 0.5, 0, 1, 1, 1]])
  })

  it('uses BlockId identity to decode an encoded state before selecting geometry', () => {
    const pressurePlateId = blockIdFor('pressure_plate')
    const slabTop = unwrap(encodeBlockState(blockIdFor('stone_slab'), { type: 'top' }))
    expect(unwrap(blockStateDefinitionOf(pressurePlateId)).blockType).toBe('pressure_plate')
    const options = resolveOptionsFromKernel({
      blockIdAt: () => pressurePlateId,
      blockStateAt: () => slabTop,
      halfWidth: BlockLength(0.1),
      halfHeight: HalfHeight(0.1),
    })
    expect(tuplesOfAABBs(unwrap(blockShapesAtResult(options, 0, 0, 0)))).toEqual([
      [1 / 16, 0, 1 / 16, 15 / 16, 0.5 / 16, 15 / 16],
    ])

    const doorOpenId = blockIdFor('door_open')
    const openDoorState = unwrap(encodeBlockState(doorOpenId, { facing: 'north', hinge: 'left' }))
    const openDoorOptions = resolveOptionsFromKernel({
      blockIdAt: () => doorOpenId,
      blockStateAt: () => openDoorState,
      halfWidth: BlockLength(0.1),
      halfHeight: HalfHeight(0.1),
    })
    expect(tuplesOfAABBs(unwrap(blockShapesAtResult(openDoorOptions, 0, 0, 0)))).toEqual([
      [0, 0, 0, 3 / 16, 1, 1],
    ])
  })

  it('keeps the resolver block id paired with an environment state callback', () => {
    const slabId = blockIdFor('stone_slab')
    const bottomSlab = unwrap(encodeBlockState(slabId, { type: 'bottom' }))
    const options = withWorld(() => false, {
      blockIdAt: () => slabId,
      environment: {
        blockAt: () => Result.succeed(sampleOf('stone_slab')),
        blockStateAt: () => bottomSlab,
      },
    })
    const result = resolveBodyResult(bodyAt(0.5, 0.6, 0.5), DT, options)
    expect(Result.isSuccess(result)).toBe(true)

    const environmentStateOnly = withWorld(() => false, {
      environment: {
        blockAt: () => Result.succeed(null),
        blockIdAt: () => slabId,
        blockStateAt: () => bottomSlab,
      },
    })
    const staticBody = { ...bodyAt(0.5, 0.6, 0.5), kind: 'static' as const }
    expect(Result.isSuccess(resolveBodyResult(staticBody, DT, environmentStateOnly))).toBe(true)
  })

  it('property: kernel door states place their thin panel from facing, hinge, and open', () => {
    const panel: Readonly<Record<BlockFacing, BoxTuple>> = {
      north: [0, 0, 0, 1, 1, 3 / 16],
      east: [13 / 16, 0, 0, 1, 1, 1],
      south: [0, 0, 13 / 16, 1, 1, 1],
      west: [0, 0, 0, 3 / 16, 1, 1],
    }
    const opposite: Readonly<Record<BlockFacing, BlockFacing>> = {
      north: 'south', east: 'west', south: 'north', west: 'east',
    }
    const openEdge: Readonly<Record<BlockFacing, Readonly<Record<'left' | 'right', BlockFacing>>>> = {
      north: { left: 'west', right: 'east' },
      east: { left: 'north', right: 'south' },
      south: { left: 'east', right: 'west' },
      west: { left: 'south', right: 'north' },
    }
    fc.assert(
      fc.property(
        fc.record({
          facing: fc.constantFrom(...K1_FACING_VALUES),
          hinge: fc.constantFrom<'left' | 'right'>('left', 'right'),
          open: fc.boolean(),
        }),
        ({ facing, hinge, open }) => {
          const actual = kernelStateShapeTuples('door', { facing, hinge, open })
          const edge = open ? openEdge[facing][hinge] : opposite[facing]
          return isDeepStrictEqual(actual, [panel[edge]])
        },
      ),
      { numRuns: 250 },
    )
  })

  describe('stairs by K1 facing, half, and snake-case shape', () => {
    for (const facing of K1_FACING_VALUES) {
      for (const half of K1_STAIR_HALF_VALUES) {
        for (const shape of K1_STAIR_SHAPE_VALUES) {
          const expected = K1_STAIRS_CANONICAL_SHAPES[shape]
            .map((box) => rotateBox(flipStairBox(box, half), facing))
          it(`${shape}, ${half}, facing ${facing}`, () => {
            expect(stateShapeTuples({ kind: 'stairs', facing, half, shape })).toEqual(expected)
          })
        }
      }
    }
  })

  describe('doors by facing, hinge, open state, and half', () => {
    const panel: Readonly<Record<BlockFacing, BoxTuple>> = {
      north: [0, 0, 0, 1, 1, 3 / 16],
      east: [13 / 16, 0, 0, 1, 1, 1],
      south: [0, 0, 13 / 16, 1, 1, 1],
      west: [0, 0, 0, 3 / 16, 1, 1],
    }
    const openEdge: Readonly<Record<BlockFacing, Readonly<Record<'left' | 'right', BlockFacing>>>> = {
      north: { left: 'west', right: 'east' },
      east: { left: 'north', right: 'south' },
      south: { left: 'east', right: 'west' },
      west: { left: 'south', right: 'north' },
    }
    const closedEdge: Readonly<Record<BlockFacing, BlockFacing>> = {
      north: 'south',
      east: 'west',
      south: 'north',
      west: 'east',
    }
    for (const facing of ['north', 'east', 'south', 'west'] as const) {
      for (const hinge of ['left', 'right'] as const) {
        for (const open of [false, true]) {
          for (const half of K1_DOOR_HALF_VALUES) {
            const expected = [panel[open ? openEdge[facing][hinge] : closedEdge[facing]]]
            it(`${open ? 'open' : 'closed'}, ${facing}, ${hinge} hinge, ${half} half`, () => {
              expect(stateShapeTuples({ kind: 'door', facing, hinge, open, half })).toEqual(expected)
            })
          }
        }
      }
    }
    for (const facing of ['north', 'east', 'south', 'west'] as const) {
      for (const hinge of ['left', 'right'] as const) {
        for (const half of K1_DOOR_HALF_VALUES) {
          it(`door_open, ${facing}, ${hinge} hinge, ${half} half`, () => {
            expect(kernelStateShapeTuples('door_open', { facing, hinge, half })).toEqual([panel[openEdge[facing][hinge]]])
          })
        }
      }
    }
  })

  describe('trapdoors by facing, open state, and half', () => {
    const panel: Readonly<Record<BlockFacing, BoxTuple>> = {
      north: [0, 0, 0, 1, 1, 3 / 16],
      east: [13 / 16, 0, 0, 1, 1, 1],
      south: [0, 0, 13 / 16, 1, 1, 1],
      west: [0, 0, 0, 3 / 16, 1, 1],
    }
    const openEdge: Readonly<Record<BlockFacing, BlockFacing>> = {
      north: 'south',
      east: 'west',
      south: 'north',
      west: 'east',
    }
    for (const facing of ['north', 'east', 'south', 'west'] as const) {
      for (const open of [false, true]) {
        for (const half of K1_STAIR_HALF_VALUES) {
          const expected = open
            ? [panel[openEdge[facing]]]
            : [half === 'bottom' ? [0, 0, 0, 1, 3 / 16, 1] : [0, 13 / 16, 0, 1, 1, 1]]
          it(`trapdoor ${open ? 'open' : 'closed'}, ${facing}, ${half} half`, () => {
            expect(stateShapeTuples({ kind: 'trapdoor', facing, open, half })).toEqual(expected)
          })
        }
      }
    }

  })

  it('matches fence post and directional connections', () => {
    const post: BoxTuple = [6 / 16, 0, 6 / 16, 10 / 16, 24 / 16, 10 / 16]
    expect(stateShapeTuples({ kind: 'fence', connections: {} })).toEqual([post])
    expect(stateShapeTuples({ kind: 'fence', connections: { north: true } })).toEqual([
      post,
      [6 / 16, 0, 0, 10 / 16, 24 / 16, 8 / 16],
    ])
    expect(stateShapeTuples({ kind: 'fence', connections: { north: true, east: true, south: true, west: true } })).toEqual([
      post,
      [6 / 16, 0, 0, 10 / 16, 24 / 16, 8 / 16],
      [6 / 16, 0, 8 / 16, 10 / 16, 24 / 16, 1],
      [8 / 16, 0, 6 / 16, 1, 24 / 16, 10 / 16],
      [0, 0, 6 / 16, 8 / 16, 24 / 16, 10 / 16],
    ])
  })

  describe('walls with K1 directional connection values', () => {
    const arm: Readonly<Record<BlockFacing, (height: number) => BoxTuple>> = {
      north: (height) => [5 / 16, 0, 0, 11 / 16, height, 11 / 16],
      east: (height) => [5 / 16, 0, 5 / 16, 1, height, 11 / 16],
      south: (height) => [5 / 16, 0, 5 / 16, 11 / 16, height, 1],
      west: (height) => [0, 0, 5 / 16, 11 / 16, height, 11 / 16],
    }
    const stateFor = (facing: BlockFacing, connection: (typeof K1_CONNECTION_VALUE_VALUES)[number]) => ({
      kind: 'wall' as const,
      connections: {
        north: facing === 'north' ? connection : 'none' as const,
        east: facing === 'east' ? connection : 'none' as const,
        south: facing === 'south' ? connection : 'none' as const,
        west: facing === 'west' ? connection : 'none' as const,
        up: false,
      },
    })
    for (const facing of K1_FACING_VALUES) {
      for (const connection of [true, 'side', 'up'] as const) {
        it(`wall ${facing} ${connection} connection has 24-pixel collision height`, () => {
          expect(stateShapeTuples(stateFor(facing, connection))).toEqual([arm[facing](24 / 16)])
        })
      }
      for (const connection of [false, 'none'] as const) {
        it(`wall ${facing} ${connection} connection is disconnected`, () => {
          expect(stateShapeTuples(stateFor(facing, connection))).toEqual([])
        })
      }
    }
    it('uses a 24-pixel center post when up is true', () => {
      expect(stateShapeTuples({
        kind: 'wall', connections: { up: true },
      })).toEqual([[4 / 16, 0, 4 / 16, 12 / 16, 24 / 16, 12 / 16]])
    })
  })

  describe('bed legs by facing and head/foot part', () => {
    const top: BoxTuple = [0, 3 / 16, 0, 1, 9 / 16, 1]
    const legs: Readonly<Record<BlockFacing, ReadonlyArray<BoxTuple>>> = {
      north: [[0, 0, 0, 3 / 16, 3 / 16, 3 / 16], [13 / 16, 0, 0, 1, 3 / 16, 3 / 16]],
      east: [[13 / 16, 0, 0, 1, 3 / 16, 3 / 16], [13 / 16, 0, 13 / 16, 1, 3 / 16, 1]],
      south: [[0, 0, 13 / 16, 3 / 16, 3 / 16, 1], [13 / 16, 0, 13 / 16, 1, 3 / 16, 1]],
      west: [[0, 0, 0, 3 / 16, 3 / 16, 3 / 16], [0, 0, 13 / 16, 3 / 16, 3 / 16, 1]],
    }
    const opposite: Readonly<Record<BlockFacing, BlockFacing>> = {
      north: 'south', east: 'west', south: 'north', west: 'east',
    }
    for (const facing of ['north', 'east', 'south', 'west'] as const) {
      for (const part of ['head', 'foot'] as const) {
        const effectiveFacing = part === 'head' ? facing : opposite[facing]
        it(`bed ${part} facing ${facing}`, () => {
          expect(stateShapeTuples({ kind: 'bed', facing, part })).toEqual([top, ...legs[effectiveFacing]])
        })
      }
    }
  })

  it('property: generated state shapes match the independent expected-shape oracle', () => {
    fc.assert(
      fc.property(blockShapeStateArbitrary, (state) => {
        const actual = stateShapeTuples(state)
        return isDeepStrictEqual(actual, expectedShapeForState(state)) && actual.every(([minX, minY, minZ, maxX, maxY, maxZ]) =>
          [minX, minY, minZ, maxX, maxY, maxZ].every(Number.isFinite) &&
          minX <= maxX && minY <= maxY && minZ <= maxZ &&
          minX >= 0 && minZ >= 0 && maxX <= 1 && maxZ <= 1 && maxY <= 24 / 16,
        )
      }),
      { numRuns: 300 },
    )
  })

  it('property: arbitrary shape inputs return a typed failure or finite ordered boxes', () => {
    fc.assert(
      fc.property(fc.anything(), (input) => {
        const result = blockShapeForCustomState(input)
        if (Result.isFailure(result)) return result.failure instanceof RangeError
        return result.success === null || shapeTuples(result.success).every(([minX, minY, minZ, maxX, maxY, maxZ]) =>
          [minX, minY, minZ, maxX, maxY, maxZ].every(Number.isFinite) &&
          minX <= maxX && minY <= maxY && minZ <= maxZ,
        )
      }),
      { numRuns: 250 },
    )
  })

  it('passes kernel-resolved identity and values to a custom shape callback', () => {
    const slabId = blockIdFor('stone_slab')
    const encodedTop = unwrap(encodeBlockState(slabId, { type: 'top' }))
    let seenBlockType: BlockType | undefined
    let seenSlabType: BlockStateValues['type'] | undefined
    const options = resolveOptionsFromKernel({
      blockIdAt: () => slabId,
      blockStateAt: () => encodedTop,
      blockShapeAt: (_bx, _by, _bz, values, blockType) => {
        seenBlockType = blockType
        seenSlabType = values?.type
        return localShape({ minX: 0, minY: 0.25, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 })
      },
      halfWidth: BlockLength(0.1),
      halfHeight: HalfHeight(0.1),
    })
    const shapes = unwrap(blockShapesAtResult(options, 0, 0, 0))

    expect(tuplesOfAABBs(shapes)).toEqual([[0, 0.25, 0, 1, 1, 1]])
    expect(seenBlockType).toBe('stone_slab')
    expect(seenSlabType).toBe('top')
  })

  it('uses resolver custom geometry during suffocation sampling', () => {
    const stone = sampleOf('stone')
    const cell = (bx: number, by: number, bz: number): boolean => bx === 0 && by === 1 && bz === 0
    const options = withWorld(() => false, {
      halfWidth: 0.1,
      halfHeight: 0.1,
      environment: {
        blockAt: (bx, by, bz) => Result.succeed(cell(bx, by, bz) ? stone : null),
      },
      blockPropertiesAt: (bx, by, bz) => cell(bx, by, bz) ? stone.properties : null,
      customBlockShapeStateAt: (bx, by, bz) => cell(bx, by, bz) ? { kind: 'carpet' } : null,
    })
    const body = bodyFrom({ kind: 'dynamic', x: 0.5, y: 1.5, z: 0.5, vx: 0, vy: 0, vz: 0 })
    const result = resolveBodyResult(body, DT, options)

    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) expect(result.success.hazards.suffocating).toBe(false)
  })

  it('property: resolving toward a compound fence never leaves the body penetrating any component', () => {
    fc.assert(
      fc.property(
        fc.record({
          north: fc.boolean(), east: fc.boolean(), south: fc.boolean(), west: fc.boolean(),
        }),
        (connections) => {
          const fence: BlockShapeStateInput = { kind: 'fence', connections }
          const options = withWorld(() => false, {
            halfWidth: 0.1,
            halfHeight: 0.1,
            customBlockShapeStateAt: (bx, by, bz) => bx === 1 && by === 0 && bz === 0 ? fence : null,
            blockPropertiesAt: () => propertiesFor('none'),
          })
          const result = resolveBodyResult(
            bodyFrom({ kind: 'dynamic', x: 0.75, y: 0.9, z: 0.5, vx: 4, vy: 0, vz: 0 }),
            DT,
            options,
          )
          if (Result.isFailure(result)) return false
          const resolvedBody = result.success.body
          const box = unwrap(entityAABB(
            resolvedBody.x,
            resolvedBody.y,
            resolvedBody.z,
            BlockLength(0.1),
            HalfHeight(0.1),
          ))
          return expectedShapeForState(fence).every((shape) => {
            const worldShape = unwrap(blockAABB(BlockAxis(1), BlockAxis(0), BlockAxis(0), localShape({
              minX: shape[0], minY: shape[1], minZ: shape[2],
              maxX: shape[3], maxY: shape[4], maxZ: shape[5],
            })))
            return !collidesWith(box, worldShape)
          })
        },
      ),
      { numRuns: 100 },
    )
  })

  it('property: resolving against every state shape leaves no body penetration', () => {
    fc.assert(
      fc.property(blockShapeStateArbitrary, (state) => {
        const options = optionsForShapeState(state, (bx, by, bz) => bx === 1 && by === 0 && bz === 0)
        const result = resolveBodyResult(
          bodyFrom({ kind: 'dynamic', x: 0.75, y: 0.45, z: 0.5, vx: 5, vy: 0, vz: 0 }),
          DT,
          options,
        )
        if (Result.isFailure(result)) return false
        const body = result.success.body
        const box = entityAABB(body.x, body.y, body.z, BlockLength(0.1), HalfHeight(0.1))
        if (Result.isFailure(box)) return false
        return expectedShapeForState(state).every((tuple) => {
          const worldShape = blockAABB(BlockAxis(1), BlockAxis(0), BlockAxis(0), localShape({
            minX: tuple[0], minY: tuple[1], minZ: tuple[2],
            maxX: tuple[3], maxY: tuple[4], maxZ: tuple[5],
          }))
          return Result.isSuccess(worldShape) && !collidesWith(box.success, worldShape.success)
        })
      }),
      { numRuns: 100 },
    )
  })
})

describe('standard non-cubic block shapes', () => {
  it('treats the kernel none shape as empty space', () => {
      const options = withWorld(() => false, {
        blockPropertiesAt: (bx, by, bz) => (bx === 0 && by === 0 && bz === 0 ? propertiesFor('none') : null),
      })
      const falling: BodyInput = { ...standingOn(0), y: CentreY(Number(HALF_H) + 1 / 16 + 0.01), vy: -1 }

      const stepped = stepBody(falling, DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.isGrounded).toBe(false)
      expect(stepped.body.y).toBeLessThan(falling.y)
  })

  it('lands on the pressure plate top face rather than the cell top', () => {
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) => (bx === 0 && by === 0 && bz === 0 ? PRESSURE_PLATE_SHAPE : null),
      })
      const falling: BodyInput = { ...standingOn(0), y: CentreY(Number(HALF_H) + 1 / 16 + 0.01), vy: -1 }

      const stepped = stepBody(falling, DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.y).toBe(Number(HALF_H) + 1 / 16)
      expect(stepped.body.vy).toBe(0)
      expect(stepped.isGrounded).toBe(true)
  })

  it('allows movement before the cactus inset and clamps exactly at it', () => {
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) => (bx === 1 && by === 1 && bz === 0 ? CACTUS_SHAPE : null),
      })
      const before: BodyInput = { ...standingOn(0), x: 0.69, y: CentreY(1.5), vx: 1 }
      const crossing: BodyInput = { ...before, x: 0.75 }

      const unobstructed = stepBody(before, DT, options, { gravityY: BlocksPerSecondSquared(0) })
      const blocked = stepBody(crossing, DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(unobstructed.body.x).toBe(0.69 + DT)
      expect(unobstructed.body.vx).toBe(1)
      expect(blocked.body.x).toBe(1 + 1 / 16 - HALF_W)
      expect(blocked.body.vx).toBe(0)
  })

  it('resolves the same shaped-block input deterministically', () => {
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) => (bx === 1 && by === 1 && bz === 0 ? CACTUS_SHAPE : null),
      })
      const body: BodyInput = { ...standingOn(0), x: 0.75, y: CentreY(1.5), vx: 1 }

      expect(stepBody(body, DT, options, { gravityY: BlocksPerSecondSquared(0) })).toStrictEqual(stepBody(body, DT, options, { gravityY: BlocksPerSecondSquared(0) }))
  })

  it('resolves the nearest component of a compound block shape', () => {
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) => (bx === 1 && by === 1 && bz === 0
          ? [
              localShape({ minX: 0.75, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }),
              localShape({ minX: 0, minY: 0, minZ: 0, maxX: 0.25, maxY: 1, maxZ: 1 }),
            ]
          : null),
      })
      const body: BodyInput = { ...standingOn(0), x: 0.5, y: CentreY(1.5), vx: 100 }

      const result = stepBody(body, DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(result.body.x).toBe(1 - HALF_W)
      expect(result.body.vx).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// AXIS ORDER — physics-resolve-y-before-x
// ---------------------------------------------------------------------------

describe('the axis order is Y, then X, then Z', () => {
  it('a body walking along flat ground crosses the seam between two floor blocks', () => {
      // THE test for the ordering, because it is the one whose failure is a
      // symptom rather than a crash: with X resolved first the player catches
      // on every block boundary and no single frame looks wrong.
      //
      // The mechanism: the integrator has just sunk the body ~3.9 mm into the
      // floor (one frame's fall). Resolve X first and the floor block AHEAD
      // overlaps the body by those 3.9 mm on all three axes, so it reads as a
      // wall and the body is clamped to x = 1 - halfWidth = 0.7 — for ever.
      // Resolve Y first and the body is lifted clear before X looks.
      const options = withWorld((_bx, by) => by === 0)
      const walking = standingOn(0, { x: 0.85, vx: REFERENCE_TOP_SPEED })

      const stepped = stepBody(walking, DT, options)

      expect(stepped.body.x).toBe(0.85 + REFERENCE_TOP_SPEED * DT)
      expect(stepped.body.x).toBeGreaterThan(1 - HALF_W)
      expect(stepped.body.vx).toBe(REFERENCE_TOP_SPEED)
      expect(stepped.body.y).toBe(restingCentre(0))
      expect(stepped.isGrounded).toBe(true)
  })

  it('and keeps crossing them: a hundred frames of walking travel the whole distance', () => {
      // One frame proves the mechanism; a hundred proves nothing accumulates.
      // Under X-first this stops dead at 0.7 and never moves again.
      const options = withWorld((_bx, by) => by === 0)
      let body = standingOn(0, { x: 0.5, vx: REFERENCE_TOP_SPEED })

      for (let frame = 0; frame < 100; frame += 1) {
        const stepped = stepBody(body, DT, options)
        expect(stepped.isGrounded).toBe(true)
        expect(stepped.body.y).toBe(restingCentre(0))
        body = stepped.body
      }

      expect(body.x).toBeCloseTo(0.5 + 100 * REFERENCE_TOP_SPEED * DT, 9)
      expect(body.x).toBeGreaterThan(13)
  })

  it('Y before X: a body falling onto a ledge does not embed sideways', () => {
      // Carried across from the reference, which keeps the same invariant with
      // the same scenario (`packages/game/test/aabb-collision-edge-cases.test.ts:220`,
      // 'Y axis is resolved before X — player falling onto a ledge does not
      // embed sideways'). Falling with a small sideways velocity: Y clamps
      // first, after which X finds nothing in the way.
      //
      // MEASURED: this one does NOT discriminate the ordering here — it stays
      // green with the horizontal phases moved in front of Y, because the
      // face-span guard in clampAxis declines the ledge's near face anyway. It
      // is kept because the behaviour is worth pinning, not because it is
      // evidence for the order; the seam and step-up tests above are that.
      const options = withWorld((_bx, by) => by === 9)
      const falling = standingOn(9, { vx: 0.5, vy: -3 })

      const stepped = stepBody(falling, DT, options)

      expect(stepped.isGrounded).toBe(true)
      expect(stepped.body.vy).toBe(0)
      expect(stepped.body.y).toBe(restingCentre(9))
      // X was never blocked: the body moved exactly as far as its velocity said.
      expect(stepped.body.vx).toBe(0.5)
      expect(stepped.body.x).toBe(0.5 + 0.5 * DT)
  })

  it('Y before X is what makes step-up work without a second horizontal pass', () => {
      // A slab in the column ahead. The Y phase lifts the body onto it, so by
      // the time X runs there is nothing to collide with. Resolve X first and
      // the slab is a wall, which is the case the reference recovers with a
      // whole second horizontal pass (`aabb-collision.ts:303-318`).
      const isSlab = (bx: number, by: number): boolean => bx === 1 && by === 1
      const options = withWorld((bx, by) => by === 0 || isSlab(bx, by), {
        blockPropertiesAt: (bx, by, _bz) => {
          if (isSlab(bx, by)) {
            return propertiesFor('slab')
          }
          if (by === 0) {
            return FULL_BLOCK_PROPERTIES
          }
          return null
        },
        stepHeight: 0.6,
      })
      const walking = standingOn(0, { x: 0.85, vx: REFERENCE_TOP_SPEED })

      const stepped = stepBody(walking, DT, options)

      // Lifted onto the slab's top face at y = 1.5, not stopped in front of it.
      expect(stepped.body.y).toBe(1.5 + Number(HALF_H))
      expect(stepped.body.x).toBe(0.85 + REFERENCE_TOP_SPEED * DT)
      expect(stepped.body.vx).toBe(REFERENCE_TOP_SPEED)
      expect(stepped.isGrounded).toBe(true)
  })

  it('with no step height injected, the same slab is a wall', () => {
      // The mechanism is here, the value is mc-sim's (docs/responsibility.md
      // §3). Default zero means the resolver on its own never lifts a body onto
      // anything it did not fall onto.
      const isSlab = (bx: number, by: number): boolean => bx === 1 && by === 1
      const options = withWorld((bx, by) => by === 0 || isSlab(bx, by), {
        blockPropertiesAt: (bx, by, _bz) => {
          if (isSlab(bx, by)) {
            return propertiesFor('slab')
          }
          if (by === 0) {
            return FULL_BLOCK_PROPERTIES
          }
          return null
        },
      })
      const walking = standingOn(0, { x: 0.85, vx: REFERENCE_TOP_SPEED })

      const stepped = stepBody(walking, DT, options)

      expect(stepped.body.x).toBe(1 - HALF_W)
      expect(stepped.body.vx).toBe(0)
      expect(stepped.body.y).toBe(restingCentre(0))
  })

  describe.each([
    { name: '+X', vx: 1, vz: 0, x: 1 - Number(HALF_W), z: 0.5, isStep: (bx: number, _bz: number) => bx >= 1 },
    { name: '-X', vx: -1, vz: 0, x: Number(HALF_W), z: 0.5, isStep: (bx: number, _bz: number) => bx <= -1 },
    { name: '+Z', vx: 0, vz: 1, x: 0.5, z: 1 - Number(HALF_W), isStep: (_bx: number, bz: number) => bz >= 1 },
    { name: '-Z', vx: 0, vz: -1, x: 0.5, z: Number(HALF_W), isStep: (_bx: number, bz: number) => bz <= -1 },
  ])('a step out from under a ceiling towards $name', ({ vx, vz, x, z, isStep }) => {
    const leaving = (step: { readonly shape: 'full' | 'slab'; readonly stepHeight: number }, ceilingCell: number) => {
      const isStepCell = (bx: number, by: number, bz: number): boolean => by === 1 && isStep(bx, bz)
      const isSolid: SolidPredicate = (bx, by, bz) =>
        by <= 0 || isStepCell(bx, by, bz) || (by === ceilingCell && !isStep(bx, bz))
      const options = withWorld(isSolid, {
        blockPropertiesAt: (bx, by, bz) => {
          if (!isSolid(bx, by, bz)) {
            return null
          }
          if (isStepCell(bx, by, bz)) {
            return propertiesFor(step.shape)
          }
          return FULL_BLOCK_PROPERTIES
        },
        stepHeight: step.stepHeight,
      })
      return stepBody(
        standingOn(0, { vx: vx * REFERENCE_TOP_SPEED, vz: vz * REFERENCE_TOP_SPEED, x, z }),
        DT,
        options,
      )
    }

    it.each([
      { shape: 'slab', stepHeight: 0.6 },
      { shape: 'full', stepHeight: 1 },
    ] as const)('stays in front of a $shape block while the ceiling is too low (step height $stepHeight)', (step) => {
      const stopped = leaving(step, 3)

      expect(stopped.body.y).toBe(restingCentre(0))
      expect(stopped.body.x).toBeCloseTo(x, 9)
      expect(stopped.body.z).toBeCloseTo(z, 9)
      expect(stopped.isGrounded).toBe(true)
    })

    it.each([
      { shape: 'slab', stepHeight: 0.6, top: 1.5 },
      { shape: 'full', stepHeight: 1, top: 2 },
    ] as const)('climbs a $shape block when the ceiling leaves room (step height $stepHeight)', ({ top, ...step }) => {
      const climbed = leaving(step, 4)

      expect(climbed.body.y).toBeCloseTo(top + Number(HALF_H), 9)
      expect(climbed.body.x).toBeCloseTo(x + vx * REFERENCE_TOP_SPEED * DT, 9)
      expect(climbed.body.z).toBeCloseTo(z + vz * REFERENCE_TOP_SPEED * DT, 9)
      expect(climbed.isGrounded).toBe(true)
    })
  })

  it('PROPERTY: a body stepping up and down under low ceilings never ends a step inside a block', () => {
    const horizontalSpeed = fc.double({ min: -6, max: 6, noNaN: true, noDefaultInfinity: true })
    const column = fc.record({ clearance: fc.integer({ min: 2, max: 4 }), floor: fc.integer({ min: 0, max: 3 }) })
    fc.assert(
      fc.property(
        fc.array(column, { minLength: 3, maxLength: 8 }),
        horizontalSpeed,
        horizontalSpeed,
        fc.double({ min: MIN_DELTA_SECS, max: MAX_DELTA_SECS, noNaN: true, noDefaultInfinity: true }),
        (columns, vx, vz, rawDelta) => {
          const columnAt = (bx: number, bz: number) => {
            const index = (((bx * 7 + bz * 13) % columns.length) + columns.length) % columns.length
            return columns[index] ?? { clearance: 2, floor: 0 }
          }
          const isSolid: SolidPredicate = (bx, by, bz) => {
            const { clearance, floor } = columnAt(bx, bz)
            return by <= floor || by > floor + clearance
          }
          const options = withWorld(isSolid, { stepHeight: 1 })
          const delta = DeltaTimeSecs(rawDelta)
          let current = standingOn(columnAt(0, 0).floor)
          for (let frame = 0; frame < 60; frame += 1) {
            current = stepBody(bodyFrom({ ...current, vx, vz }), delta, options).body
            if (penetratesSomething(current, isSolid)) {
              return false
            }
          }
          return true
        },
      ),
      { numRuns: 200 },
    )
  })

  it('rejects a step when the raised retry still collides on X', () => {
      const isSlab = (bx: number, by: number): boolean => bx === 1 && by === 1
      const isOverhead = (bx: number, by: number): boolean => bx === 1 && by === 2
      const options = withWorld((bx, by) => by === 0 || isSlab(bx, by) || isOverhead(bx, by), {
        blockPropertiesAt: (bx, by, _bz) => {
          if (isSlab(bx, by)) {
            return propertiesFor('slab')
          }
          if (by === 0 || isOverhead(bx, by)) {
            return FULL_BLOCK_PROPERTIES
          }
          return null
        },
        stepHeight: 0.6,
      })
      const walking = standingOn(0, { x: 0.85, vx: REFERENCE_TOP_SPEED })

      const result = stepBody(walking, DT, options)

      expect(result.body.x).toBe(1 - HALF_W)
      expect(result.body.vx).toBe(0)
      expect(result.body.y).toBe(restingCentre(0))
  })

  it('rejects a step when the raised retry still collides on Z', () => {
      const isSlab = (bz: number, by: number): boolean => bz === 1 && by === 1
      const isOverhead = (bz: number, by: number): boolean => bz === 1 && by === 2
      const options = withWorld((_bx, by, bz) => by === 0 || isSlab(bz, by) || isOverhead(bz, by), {
        blockPropertiesAt: (_bx, by, bz) => {
          if (isSlab(bz, by)) {
            return propertiesFor('slab')
          }
          if (by === 0 || isOverhead(bz, by)) {
            return FULL_BLOCK_PROPERTIES
          }
          return null
        },
        stepHeight: 0.6,
      })
      const walking = standingOn(0, { z: 0.85, vz: REFERENCE_TOP_SPEED })

      const result = stepBody(walking, DT, options)

      expect(result.body.z).toBe(1 - HALF_W)
      expect(result.body.vz).toBe(0)
      expect(result.body.y).toBe(restingCentre(0))
  })

  it('does not treat a shape above step reach as support', () => {
      const body = standingOn(0)
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) =>
          bx === 0 && by === 1 && bz === 0
            ? localShape({ minX: 0, maxX: 1, minY: 0.25, maxY: 1, minZ: 0, maxZ: 1 })
            : null,
        stepHeight: 0.6,
      })

      const result = tryStepUp(
        body,
        body.y,
        { blocked: true, position: body.x, velocity: 0 },
        { blocked: false, position: body.z, velocity: 0 },
        0,
        options,
      )

      expect(result).toBeNull()
  })

  it('uses zero step height when none is configured', () => {
      const body = standingOn(0)
      const result = tryStepUp(
        body,
        body.y,
        { blocked: true, position: body.x, velocity: 0 },
        { blocked: false, position: body.z, velocity: 0 },
        0,
        withWorld(() => false),
      )

      expect(result).toBeNull()
  })

  it('keeps the highest support when later shapes are lower', () => {
      const body = standingOn(0)
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) =>
          bx === 0 && by === 1 && bz === 0
            ? [
              localShape({ minX: 0, maxX: 1, minY: 0, maxY: 0.5, minZ: 0, maxZ: 1 }),
              localShape({ minX: 0, maxX: 1, minY: 0, maxY: 0.25, minZ: 0, maxZ: 1 }),
            ]
            : null,
        stepHeight: 0.6,
      })

      const result = tryStepUp(
        body,
        body.y,
        { blocked: true, position: body.x, velocity: 0 },
        { blocked: false, position: body.z, velocity: 0 },
        0,
        options,
      )

      expect(result?.y).toBe(1.5 + Number(HALF_H))
  })

  it('does not treat an epsilon-only horizontal contact as support', () => {
      const body = standingOn(0)
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) =>
          bx === 0 && by === 1 && bz === 0
            ? localShape({ minX: 0, maxX: body.x - HALF_W + CONTACT_EPSILON / 2, minY: 0, maxY: 0.5, minZ: 0, maxZ: 1 })
            : null,
        stepHeight: 0.6,
      })

      const result = tryStepUp(
        body,
        body.y,
        { blocked: true, position: body.x, velocity: 0 },
        { blocked: false, position: body.z, velocity: 0 },
        0,
        options,
      )

      expect(result).toBeNull()
  })

  it('rejects a backward step when the raised retry still collides on X', () => {
      const body = standingOn(0, { vx: -1 })
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) =>
          bx === 0 && by === 2 && bz === 0
            ? localShape({ minX: 0, maxX: 0.5, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
            : null,
        stepHeight: 0.6,
      })

      const result = tryStepUp(
        body,
        body.y,
        { blocked: true, position: body.x, velocity: -1 },
        { blocked: false, position: body.z, velocity: 0 },
        0,
        options,
      )

      expect(result).toBeNull()
  })

  it('rejects a backward step when the raised retry still collides on Z', () => {
      const body = standingOn(0, { vz: -1 })
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) =>
          bx === 0 && by === 2 && bz === 0
            ? localShape({ minX: 0, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 0.5 })
            : null,
        stepHeight: 0.6,
      })

      const result = tryStepUp(
        body,
        body.y,
        { blocked: false, position: body.x, velocity: 0 },
        { blocked: true, position: body.z, velocity: -1 },
        0,
        options,
      )

      expect(result).toBeNull()
  })

  it('Z is resolved against the X the previous phase corrected, so a body slides along a wall', () => {
      // A wall along +X with a block behind its corner. Walking diagonally into
      // it, X stops the body at the wall face — and that correction takes the
      // body OUT of the column the second block sits in, so Z is free and the
      // body slides along the wall instead of sticking to it.
      //
      // Resolve Z against the pre-X position and the second block is still in
      // range, so Z is clamped too and the body stops dead in the middle of a
      // flat wall. That is the "sticky wall" symptom, and it is the only thing
      // separating the two orders here: with the corrected X the block is
      // exactly touching, and touching is not colliding.
      const options = withWorld((bx, by, bz) => by === 0 || (by === 1 && bx === 1 && (bz === 0 || bz === 1)))
      const diagonal = standingOn(0, { x: 0.85, z: 0.85, vx: 4, vz: 4 })

      const stepped = stepBody(diagonal, DT, options)

      expect(stepped.body.x).toBe(1 - HALF_W)
      expect(stepped.body.vx).toBe(0)
      // Z untouched: the body keeps sliding.
      expect(stepped.body.z).toBe(0.85 + 4 * DT)
      expect(stepped.body.vz).toBe(4)
      expect(stepped.isGrounded).toBe(true)
  })

  it('walking into an inside corner stops on both axes without either phase teleporting the body', () => {
      // The block diagonally across the corner overlaps the body on both
      // horizontal axes — deeply on X, shallowly on Z. Resolving X against its
      // far-side face would move the body a whole block backwards; the face
      // must be one the body actually came in through.
      const options = withWorld((bx, by, bz) => by === 0 || (by === 1 && (bx === 1 || bz === 1)))
      const diagonal = standingOn(0, { x: 0.85, z: 0.85, vx: 4, vz: 4 })

      const stepped = stepBody(diagonal, DT, options)

      expect(stepped.body.x).toBe(1 - HALF_W)
      expect(stepped.body.z).toBe(1 - HALF_W)
      expect(stepped.body.vx).toBe(0)
      expect(stepped.body.vz).toBe(0)
      expect(stepped.isGrounded).toBe(true)
  })
})

describe('continuous collision for high-speed steps', () => {
  const FAST_DT = DeltaTimeSecs(0.25)

  it('stops at the first wall crossed, even after crossing several empty voxels', () => {
      const options = withWorld((bx, by, bz) => by === 0 || (bx === 2 && by === 1 && bz === 0))
      const fast = standingOn(0, { vx: 100 })

      const stepped = stepBody(fast, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.x).toBeCloseTo(2 - HALF_W, 12)
      expect(stepped.body.vx).toBe(0)
      expect(stepped.body.y).toBe(fast.y)
  })

  it('does not tunnel through a thin collision shape', () => {
      const thin = localShape({ minX: 0.45, maxX: 0.55, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
      const options = withWorld(() => false, {
        blockShapeAt: (bx, by, bz) => (bx === 2 && by === 1 && bz === 0 ? thin : null),
      })
      const fast = standingOn(0, { vx: 100 })

      const stepped = stepBody(fast, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.x).toBeCloseTo(2.45 - HALF_W, 12)
      expect(stepped.body.vx).toBe(0)
  })

  it('catches a ceiling crossed by a high-speed vertical launch', () => {
      const options = withWorld((bx, by, bz) => bx === 0 && by === 4 && bz === 0)
      const rising: BodyInput = { ...standingOn(0), y: CentreY(1.5), vy: 100 }

      const stepped = stepBody(rising, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.y).toBeCloseTo(4 - Number(HALF_H), 12)
      expect(stepped.body.vy).toBe(0)
  })

  it('stops on X at an exact diagonal corner and slides on along Z, deterministically', () => {
      const options = withWorld((bx, by, bz) => bx === 2 && by === 1 && bz === 2)
      const diagonal = standingOn(0, { vx: 100, vz: 100 })

      const first = stepBody(diagonal, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })
      const second = stepBody(diagonal, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(first).toStrictEqual(second)
      expect(first.body.x).toBeCloseTo(2 - HALF_W, 12)
      expect(first.body.z).toBeCloseTo(diagonal.z + 100 * FAST_DT, 12)
      expect(first.body.vx).toBe(0)
      expect(first.body.vz).toBe(100)
  })

  it('selects the earliest hit rather than the first candidate returned by the world', () => {
      const options = withWorld((bx, by, bz) =>
        (bx === 1 && by === 5 && bz === 0) || (bx === 2 && by === 3 && bz === 0),
      )
      const diagonal: BodyInput = { ...standingOn(0), y: CentreY(1.5), vx: 50, vy: 100 }

      const stepped = stepBody(diagonal, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.x).toBeCloseTo(2 - HALF_W, 12)
      expect(stepped.body.vx).toBe(0)
  })

  it('uses Y before X when two swept faces are reached simultaneously', () => {
      const options = withWorld((bx, by, bz) =>
        (bx === 1 && by === 4 && bz === 0) || (bx === 2 && by === 2 && bz === 0),
      )
      const diagonal: BodyInput = { ...standingOn(0), y: CentreY(1.5), vx: 75, vy: 100 }

      const stepped = stepBody(diagonal, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.y).toBeCloseTo(4 - Number(HALF_H), 12)
      expect(stepped.body.vy).toBe(0)
  })

  it('uses X before Z when two swept faces are reached simultaneously', () => {
      const options = withWorld((bx, by, bz) =>
        (bx === 1 && by === 1 && bz === 4) || (bx === 2 && by === 1 && bz === 3),
      )
      const diagonal = standingOn(0, { vx: 75, vz: 200 })

      const stepped = stepBody(diagonal, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.x).toBeCloseTo(2 - HALF_W, 12)
      expect(stepped.body.vx).toBe(0)
  })

  it('blocks motion into an initial contact but permits motion away from it', () => {
      const options = withWorld((bx, by, bz) => bx === 1 && by === 1 && bz === 0)
      const touching = standingOn(0, { x: 1 - HALF_W })

      const inward = stepBody({ ...touching, vx: 100 }, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })
      const outward = stepBody({ ...touching, vx: -100 }, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(inward.body.x).toBe(touching.x)
      expect(inward.body.vx).toBe(0)
      expect(outward.body.x).toBeCloseTo(touching.x - 25, 12)
      expect(outward.body.vx).toBe(-100)
  })

  it('does not turn a pre-existing overlap into a trap', () => {
      const options = withWorld((bx, by, bz) => bx === 1 && by === 1 && bz === 0)
      const overlapping = standingOn(0, { x: 1.5, vx: -100 })

      const escaped = stepBody(overlapping, FAST_DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(escaped.body.x).toBeCloseTo(-23.5, 12)
      expect(escaped.body.vx).toBe(-100)
  })

  it.each([
    { width: 0.6, distance: 0.7875, gap: 0 },
    { width: 0.6, distance: 0.7875, gap: 0.15 },
    { width: 0.6, distance: 1.6625, gap: 0.5 },
    { width: 0.4, distance: 0.7875, gap: 0.2 },
    { width: 0.3, distance: 0.35, gap: 0 },
    { width: 0.9, distance: 1.2, gap: 0.1 },
  ])('stops a $width wide body that a $distance step would leave inside the wall, $gap away', ({ width, distance, gap }) => {
      const halfWidth = width / 2
      const speed = distance / DT
      for (const axis of ['x', 'z'] as const) {
        for (const direction of [1, -1]) {
          const options = withWorld((bx, _by, bz) => (axis === 'x' ? bx : bz) === 3 * direction, { halfWidth })
          const face = direction > 0 ? 3 : -2
          const start = bodyAt(0.5, 1.9, 0.5)
          const velocity = axis === 'x' ? { vx: speed * direction } : { vz: speed * direction }

          const stepped = stepBody(
            { ...start, [axis]: face - direction * (halfWidth + gap), ...velocity },
            DT,
            options,
            { gravityY: 0 },
          )

          expect(stepped.body[axis]).toBeCloseTo(face - direction * halfWidth, 12)
          expect(stepped.body[axis === 'x' ? 'vx' : 'vz']).toBe(0)
        }
      }
  })

  it('stops at a touching wall when the step is exactly as long as the body is wide', () => {
      for (const width of [0.3, 0.4, 0.6, 0.9]) {
        for (let wall = -40; wall <= 40; wall += 1) {
          const options = withWorld((bx) => bx === wall, { halfWidth: width / 2 })
          const start = bodyAt(wall - width / 2, 1.9, 0.5, width / DT)

          expect(stepBody(start, DT, options, { gravityY: 0 }).body.x).toBeCloseTo(start.x, 9)
        }
      }
  })

  it('carries a fast body across the seams of a flat floor without stopping it', () => {
      for (const { vx, vz } of [{ vx: 15.75, vz: 0 }, { vx: 0, vz: -40 }, { vx: 33.25, vz: 21 }]) {
        for (let offset = 0; offset < 1; offset += 0.05) {
          const start = standingOn(0, { x: offset, vx, vz })

          const stepped = stepBody(start, DT, withWorld(groundUpTo(0)))

          expect(stepped.body.x).toBeCloseTo(offset + vx * DT, 9)
          expect(stepped.body.z).toBeCloseTo(0.5 + vz * DT, 9)
          expect(stepped.body.y).toBeCloseTo(start.y, 9)
          expect(stepped.isGrounded).toBe(true)
        }
      }
  })

  it('lands a fast fall on the floor it reaches before a wall it brushes later', () => {
      const solid = new Set(['0,-2,0', '0,0,-1', '-1,-1,0', '0,-3,-1'])
      const options = withWorld((bx, by, bz) => solid.has(`${bx},${by},${bz}`))
      const falling = bodyAt(0.45, 0.15, 0.35, -7.35, -30, -3.1)

      const stepped = stepBody(falling, DT, options)

      expect(stepped.body.y).toBeCloseTo(-1 + Number(HALF_H), 9)
      expect(stepped.body.vy).toBe(0)
      expect(stepped.isGrounded).toBe(true)
  })

  it.each([
    { axis: 'x', side: 1 },
    { axis: 'x', side: -1 },
    { axis: 'z', side: 1 },
    { axis: 'z', side: -1 },
  ] as const)('falls past the seams of a wall it touches as fast as in open air (axis $axis, side $side)', ({ axis, side }) => {
      const wall = withWorld((bx, _by, bz) => (axis === 'x' ? bx : bz) === side)
      const face = side > 0 ? 1 : 0
      const velocityAxis = axis === 'x' ? 'vx' : 'vz'
      for (const press of [0, REFERENCE_TOP_SPEED]) {
        let open: BodyInput = bodyAt(0.5, 90.95, 0.5)
        let touching: BodyInput = { ...open, [axis]: face - side * HALF_W }
        for (let step = 0; step < 60; step += 1) {
          open = stepBody(open, DT, withWorld(() => false)).body
          touching = stepBody({ ...touching, [velocityAxis]: press * side }, DT, wall).body

          expect(touching.vy).toBe(open.vy)
          expect(touching.y).toBeCloseTo(open.y, 9)
          expect(touching[axis]).toBeCloseTo(face - side * HALF_W, 9)
        }
        expect(open.vy).toBeLessThan(-20)
      }
  })

  it.each([
    { along: 'x', across: 'z' },
    { along: 'z', across: 'x' },
  ] as const)('slides along $along past the seams of a wall it touches without stopping', ({ along, across }) => {
      const options = withWorld((bx, _by, bz) => (across === 'x' ? bx : bz) === 1)
      const speedAxis = along === 'x' ? 'vx' : 'vz'
      for (const speed of [15.75, -40]) {
        let body: BodyInput = { ...bodyAt(0.5, 1.9, 0.5), [across]: 1 - HALF_W, [speedAxis]: speed }
        for (let step = 1; step <= 10; step += 1) {
          ({ body } = stepBody(body, DT, options, { gravityY: 0 }))

          expect(body[speedAxis]).toBe(speed)
          expect(body[along]).toBeCloseTo(0.5 + speed * DT * step, 9)
          expect(body[across]).toBeCloseTo(1 - HALF_W, 9)
        }
      }
  })

  it.each([
    {
      name: 'a rise under one block beside another',
      halfWidth: 0.3,
      halfHeight: 0.3,
      deltaTime: 0.05,
      start: bodyAt(0.7, 0.06283198855817318, -0.3, 6.631857238244265, 40, 0),
      cubes: ['0,2,-1', '0,2,0', '1,1,-1'],
      end: { x: 0.7 + 6.631857238244265 * 0.05, y: 0.7, z: -0.3 },
    },
    {
      name: 'a rise against a touching ceiling towards a post',
      halfWidth: 0.45,
      halfHeight: 0.7,
      deltaTime: 0.03844352027215064,
      start: bodyAt(2.45, 2.3, 3.45, 22.0884416019544, 23.470662138424814, 0),
      cubes: ['2,3,3', '3,1,2'],
      post: '3,1,3',
      end: { x: 2.925, y: 2.3, z: 3.45 },
    },
    {
      name: 'a steep rise towards a wall',
      halfWidth: 0.3,
      halfHeight: 0.3,
      deltaTime: 1 / 60,
      start: bodyAt(-0.7, -0.3, 0.4375, 0, 95.34977339208126, 16),
      cubes: ['-2,0,1', '-1,0,1', '-1,1,0'],
      end: { x: -0.7, y: 0.7, z: 0.7 },
    },
  ])('stops below the ceiling while a block only touches the body: $name', ({ halfWidth, halfHeight, deltaTime, start, cubes, post, end }) => {
      const cube = localShape({ minX: 0, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
      const thinPost = localShape({ minX: 0.375, maxX: 0.625, minY: 0, maxY: 1, minZ: 0.375, maxZ: 0.625 })
      const options = withWorld(() => false, {
        halfWidth,
        halfHeight,
        stepHeight: 0.6,
        blockShapeAt: (bx, by, bz) => {
          const cell = `${bx},${by},${bz}`
          if (cell === post) return thinPost
          return cubes.includes(cell) ? cube : null
        },
      })

      const { body } = stepBody(start, DeltaTimeSecs(deltaTime), options, { gravityY: 0 })

      expect(body.x).toBeCloseTo(end.x, 9)
      expect(body.y).toBeCloseTo(end.y, 9)
      expect(body.z).toBeCloseTo(end.z, 9)
      expect(body.vy).toBe(0)
  })

  it('property: a body that starts clear of every block ends clear of every block', () => {
      const span = 7
      const displacement = fc.double({ min: -3, max: 3, noNaN: true })
      const within = fc.double({ min: 0, max: 1, noNaN: true })
      fc.assert(
        fc.property(
          fc.uniqueArray(fc.integer({ min: 0, max: span ** 3 - 1 }), { minLength: 10, maxLength: 60 }),
          fc.constantFrom({ width: 0.6, height: 1.8 }, { width: 0.4, height: 0.7 }, { width: 0.9, height: 0.9 }),
          fc.tuple(within, within, within),
          fc.tuple(displacement, displacement, displacement),
          (cells, { width, height }, [x, y, z], [dx, dy, dz]) => {
            const blocks = cells.map((cell) => ({
              bx: (cell % span) - 3,
              by: (Math.floor(cell / span) % span) - 3,
              bz: Math.floor(cell / span ** 2) - 3,
            }))
            const keys = new Set(blocks.map(({ bx, by, bz }) => `${bx},${by},${bz}`))
            const halfHeight = height / 2
            const overlapped = (body: BodyInput): boolean => {
              const box = unwrap(entityAABB(
                PositionAxis(body.x), CentreY(body.y), PositionAxis(body.z), BlockLength(width / 2), HalfHeight(halfHeight),
              ))
              return blocks.some(({ bx, by, bz }) =>
                collidesWith(box, unwrap(blockAABB(BlockAxis(bx), BlockAxis(by), BlockAxis(bz)))))
            }
            const start = bodyAt(x, y, z, dx / DT, dy / DT, dz / DT)
            fc.pre(!overlapped(start))
            const options = withWorld((bx, by, bz) => keys.has(`${bx},${by},${bz}`), { halfWidth: width / 2, halfHeight })

            const stepped = stepBody(start, DT, options, { gravityY: 0, terminalVelocityY: -100 })

            expect(overlapped(stepped.body)).toBe(false)
          },
        ),
        { numRuns: 1000 },
      )
  })
})

// ---------------------------------------------------------------------------
// THE GROUND CLAMP AND ITS ORDER — physics-resolve-runs-after-integrate (P-3)
// ---------------------------------------------------------------------------

describe('the ground clamp lives inside the resolver and runs after integrate', () => {
  it('a body falling onto a floor is clamped to it, with its downward velocity zeroed', () => {
      // `y = maxFloorY + halfH; vy = 0` — the reference's three lines
      // (aabb-collision.ts:281-285), which are the only ground clamp in its
      // codebase. There is no separate snap pass here either.
      const options = withWorld(groundUpTo(63))
      // Half a frame's worth of fall above the floor, moving down at 5 m/s: one
      // step overshoots and the clamp takes it back to the surface exactly.
      const falling = standingOn(63, { y: CentreY(restingCentre(63) + 0.05), vy: -5 })

      const stepped = stepBody(falling, DT, options)

      expect(stepped.body.y).toBe(restingCentre(63))
      expect(stepped.body.vy).toBe(0)
      expect(stepped.isGrounded).toBe(true)
  })

  it('REGRESSION: reversing the order leaves the body sunk one frame’s fall INTO the floor', () => {
      // docs/design-notes.md P-3 asks for this test and predicts the body
      // "hovers one frame's fall above the floor". MEASURED, THE SIGN IS THE
      // OTHER WAY: integrate-after-resolve leaves the body one frame's fall
      // BELOW the floor, permanently, because the last thing that happens each
      // frame is the fall and nothing corrects it until the next frame has
      // already been observed. The invariant P-3 defends is untouched — the
      // order is load-bearing and this is what breaking it costs — but the
      // symptom it names is wrong, and the note now says so.
      const options = withWorld(groundUpTo(63))
      const oneFramesFall = Math.abs(GRAVITY_Y) * DT * DT

      let right = standingOn(63)
      let wrong = standingOn(63)
      for (let frame = 0; frame < 50; frame += 1) {
        right = stepBody(right, DT, options).body
        wrong = integrateBody(resolveBody(wrong, DT, options).body, DT)
      }

      expect(right.y).toBe(restingCentre(63))
      expect(wrong.y).toBeLessThan(right.y)
      expect(right.y - wrong.y).toBeCloseTo(oneFramesFall, 12)
      // Permanent: it is a fixed point, not a transient that settles.
      expect(integrateBody(resolveBody(wrong, DT, options).body, DT).y).toBe(wrong.y)
  })

  it('a body pushed up into a ceiling stops there and is not grounded', () => {
      const options = withWorld((_bx, by) => by === 0 || by === 3)
      // Head 1 cm under the ceiling's underside at y = 3, moving up at 8 m/s:
      // one step would put the head 0.146 through it.
      const jumping = standingOn(0, { y: CentreY(3 - Number(HALF_H) - 0.01), vy: 8 })

      const stepped = stepBody(jumping, DT, options)

      expect(stepped.body.y).toBe(3 - Number(HALF_H))
      expect(stepped.body.vy).toBe(0)
      expect(stepped.isGrounded).toBe(false)
  })

  it('a wall is not a floor: walking into a full block does not climb it', () => {
      // Without a reach test on the Y phase every wall is climbable — the body
      // overlaps the wall block, the wall's top face is the highest one around,
      // and the body is teleported on top of it. The reference explains this at
      // aabb-collision.ts:20-25 and needs MAX_STEP_UP for it; here the reach is
      // the step's own fall, so no constant is involved.
      const options = withWorld((bx, by) => by === 0 || (bx === 1 && by === 1))
      const walking = standingOn(0, { x: 0.85, vx: REFERENCE_TOP_SPEED })

      const stepped = stepBody(walking, DT, options)

      expect(stepped.body.y).toBe(restingCentre(0))
      expect(stepped.body.x).toBe(1 - HALF_W)
      expect(stepped.body.vx).toBe(0)
  })
})

describe('a wall is not a ceiling: rising while pressed against one (P-9 9-8)', () => {
  const CLIMB_SPEED = 2.35
  const PRESS_SPEED = 3
  const LADDER_ID = blockIdFor('ladder')
  const STONE_ID = blockIdFor('stone')
  const footOf = (body: Body): number => Number(body.y) - Number(HALF_H)

  /** Five ladder rungs on the west face of a five-block wall; the ground is at y = 0. */
  const ladderWorld = (ceilingCell?: number): ResolveOptions => {
    const ladderState = unwrap(encodeBlockState(LADDER_ID, { facing: 'west' }))
    const isLadder = (bx: number, by: number, bz: number): boolean => bx === 0 && bz === 0 && by >= 1 && by <= 5
    const isStone = (bx: number, by: number): boolean => by <= 0 || by === ceilingCell || (bx >= 1 && by <= 5)
    return resolveOptionsFromKernel({
      blockIdAt: (bx, by, bz) => {
        if (isStone(bx, by)) return STONE_ID
        return isLadder(bx, by, bz) ? LADDER_ID : null
      },
      blockStateAt: (bx, by, bz) => (!isStone(bx, by) && isLadder(bx, by, bz) ? ladderState : undefined),
      halfWidth: BlockLength(HALF_W),
      halfHeight: HALF_H,
    })
  }

  const climb = (options: ResolveOptions, delta: ReturnType<typeof DeltaTimeSecs>, frames: number) => {
    let current = resolveBody(standingOn(0, { vx: PRESS_SPEED }), delta, options)
    for (let frame = 0; frame < frames; frame += 1) {
      const vy = current.hazards.climbable ? CLIMB_SPEED : current.body.vy
      current = stepBody({ ...current.body, vx: PRESS_SPEED, vy }, delta, options, {
        gravityY: current.hazards.climbable ? 0 : Number(GRAVITY_Y),
      })
    }
    return current
  }

  it.each([MAX_DELTA_SECS, 1 / 60])('climbs five ladder rungs onto the wall while pressing into it (dt %d)', (rawDelta) => {
    const delta = DeltaTimeSecs(rawDelta)
    const top = climb(ladderWorld(), delta, Math.ceil(4 / rawDelta))

    expect(top.isGrounded).toBe(true)
    expect(footOf(top.body)).toBeCloseTo(6, 9)
    expect(top.body.x).toBeGreaterThan(1)
  })

  it.each([MAX_DELTA_SECS, 1 / 60])('still stops under a block above the ladder (dt %d)', (rawDelta) => {
    const delta = DeltaTimeSecs(rawDelta)
    const stopped = climb(ladderWorld(5), delta, Math.ceil(4 / rawDelta))

    expect(Number(stopped.body.y) + Number(HALF_H)).toBeCloseTo(5, 9)
    expect(stopped.body.vy).toBe(0)
  })

  it.each([
    { name: '+X', vx: PRESS_SPEED, vz: 0, x: 1 - Number(HALF_W), z: 0.5 },
    { name: '-X', vx: -PRESS_SPEED, vz: 0, x: Number(HALF_W), z: 0.5 },
    { name: '+Z', vx: 0, vz: PRESS_SPEED, x: 0.5, z: 1 - Number(HALF_W) },
    { name: '-Z', vx: 0, vz: -PRESS_SPEED, x: 0.5, z: Number(HALF_W) },
    { name: 'the +X+Z corner', vx: PRESS_SPEED, vz: PRESS_SPEED, x: 1 - Number(HALF_W), z: 1 - Number(HALF_W) },
  ])('passes the seam between two wall blocks when pressed into $name', ({ vx, vz, x, z }) => {
    // A one-block shaft: every column except (0, 0) is solid.
    const options = withWorld((bx, by, bz) => by <= 0 || bx !== 0 || bz !== 0)
    const headBelowSeam = 3 - 0.01 - Number(HALF_H)

    const stepped = stepBody(bodyAt(x, headBelowSeam, z, vx, CLIMB_SPEED, vz), DT, options, { gravityY: 0 })

    expect(stepped.body.y).toBeCloseTo(headBelowSeam + CLIMB_SPEED * Number(DT), 9)
    expect(stepped.body.vy).toBe(CLIMB_SPEED)
    expect(stepped.body.x).toBeCloseTo(x, 9)
    expect(stepped.body.z).toBeCloseTo(z, 9)
  })

  it('stops the head at a block it was already under, even while moving out from below it', () => {
    const options = withWorld((bx, by) => by === 0 || (bx === 0 && by === 3))
    const rising = standingOn(0, { vx: PRESS_SPEED, vy: 8, y: CentreY(3 - Number(HALF_H) - 0.01) })

    const stepped = stepBody(rising, DT, options)

    expect(stepped.body.y).toBe(3 - Number(HALF_H))
    expect(stepped.body.vy).toBe(0)
  })

  /** The first of sixty jumping steps, over uneven columns and under an uneven ceiling, that ends inside a block. */
  const firstStepInsideABlock = (
    heights: ReadonlyArray<number>,
    ceilingCell: number,
    vx: number,
    vz: number,
    rawDelta: number,
  ) => {
    const isSolid: SolidPredicate = (bx, by, bz) => {
      const index = (((bx * 7 + bz * 13) % heights.length) + heights.length) % heights.length
      return by <= (heights[index] ?? 0) || by >= ceilingCell - (heights[index] ?? 0) % 2
    }
    const options = withWorld(isSolid)
    const delta = DeltaTimeSecs(rawDelta)
    let current = stepBody(bodyAt(0.5, 7, 0.5), delta, options)
    for (let frame = 0; frame < 60; frame += 1) {
      const vy = current.isGrounded ? 8.4 : Number(current.body.vy)
      const before = { ...current.body, vx, vy, vz }
      current = stepBody(before, delta, options)
      if (penetratesSomething(current.body, isSolid)) {
        return { frame, before, after: current.body, box: boxOf(current.body) }
      }
    }
    return null
  }

  it('keeps a body that jumps diagonally over broken terrain out of the blocks', () => {
    expect(firstStepInsideABlock([0, 4, 1], 9, 5.999999990000009, -4.941176471764711, 0.04999999999999993)).toBeNull()
  })

  it.each([
    { along: 'x', side: 1 },
    { along: 'x', side: -1 },
    { along: 'z', side: 1 },
    { along: 'z', side: -1 },
  ] as const)('keeps a wide body on the ledge that a wall pushes it back over ($along, side $side)', ({ along, side }) => {
    // The step alone would carry the body off the ledge and over a pit one block wide.
    const options = withWorld((bx, by, bz) => {
      const cell = along === 'x' ? bx : bz
      const ahead = side === 1 ? cell : -1 - cell
      return ahead >= 2 || (ahead <= 0 && by <= 0)
    }, { halfWidth: 0.7 })
    const rest = side * 1.3
    const speed = side * 9
    const pressing = standingOn(0, along === 'x' ? { x: rest, vx: speed } : { z: rest, vz: speed })

    const stepped = stepBody(pressing, DeltaTimeSecs(MAX_DELTA_SECS), options)

    expect(stepped.body.y).toBe(pressing.y)
    expect(stepped.body[along]).toBeCloseTo(rest, 9)
    expect(stepped.isGrounded).toBe(true)
  })

  it('PROPERTY: jumping against broken terrain never ends a step inside a block', () => {
    const horizontalSpeed = fc.double({ min: -6, max: 6, noNaN: true, noDefaultInfinity: true })
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 3, maxLength: 8 }),
        fc.integer({ min: 9, max: 11 }),
        horizontalSpeed,
        horizontalSpeed,
        fc.double({ min: MIN_DELTA_SECS, max: MAX_DELTA_SECS, noNaN: true, noDefaultInfinity: true }),
        (heights, ceilingCell, vx, vz, rawDelta) =>
          firstStepInsideABlock(heights, ceilingCell, vx, vz, rawDelta) === null,
      ),
      { numRuns: 200 },
    )
  })
})

describe('a wall is not a floor: coming down while pressed against one (P-9 9-8)', () => {
  const WALK_SPEED = 4.317
  const STEP_HEIGHT = 0.6
  const JUMP_SPEED = 5
  const footOf = (body: Body): number => Number(body.y) - Number(HALF_H)

  /** Ground up to y = 1 with a wall of `height` blocks filling x >= 1. */
  const wallWorld = (height: number): ResolveOptions =>
    withWorld((bx, by) => by <= 0 || (bx >= 1 && by <= height), { stepHeight: STEP_HEIGHT })

  const pressIntoWall = (start: Body, delta: ReturnType<typeof DeltaTimeSecs>, options: ResolveOptions) => {
    let current = stepBody(start, delta, options)
    for (let frame = 1; frame < Math.ceil(4 / Number(delta)); frame += 1) {
      current = stepBody({ ...current.body, vx: WALK_SPEED }, delta, options)
    }
    return current
  }

  it.each([
    { height: 2, rawDelta: MAX_DELTA_SECS },
    { height: 3, rawDelta: MAX_DELTA_SECS },
    { height: 4, rawDelta: MAX_DELTA_SECS },
    { height: 10, rawDelta: MAX_DELTA_SECS },
    { height: 2, rawDelta: 1 / 60 },
    { height: 3, rawDelta: 1 / 60 },
    { height: 4, rawDelta: 1 / 60 },
    { height: 10, rawDelta: 1 / 60 },
  ])('comes back to the ground after jumping at a wall of $height (dt $rawDelta)', ({ height, rawDelta }) => {
    const jumping = standingOn(0, { vx: WALK_SPEED, vy: JUMP_SPEED, x: 1 - Number(HALF_W) })

    const settled = pressIntoWall(jumping, DeltaTimeSecs(rawDelta), wallWorld(height))

    expect(settled.isGrounded).toBe(true)
    expect(footOf(settled.body)).toBeCloseTo(1, 9)
    expect(settled.body.x).toBeCloseTo(1 - Number(HALF_W), 9)
  })

  it.each([MAX_DELTA_SECS, 1 / 60])('still jumps onto a wall one block high (dt %d)', (rawDelta) => {
    const jumping = standingOn(0, { vx: WALK_SPEED, vy: JUMP_SPEED, x: 1 - Number(HALF_W) })

    const settled = pressIntoWall(jumping, DeltaTimeSecs(rawDelta), wallWorld(1))

    expect(settled.isGrounded).toBe(true)
    expect(footOf(settled.body)).toBeCloseTo(2, 9)
    expect(settled.body.x).toBeGreaterThan(1)
  })

  it.each([MAX_DELTA_SECS, 1 / 60])('falls past every seam of a tall wall (dt %d)', (rawDelta) => {
    const falling = standingOn(0, { vx: WALK_SPEED, x: 1 - Number(HALF_W), y: CentreY(5.3 + Number(HALF_H)) })

    const settled = pressIntoWall(falling, DeltaTimeSecs(rawDelta), wallWorld(10))

    expect(settled.isGrounded).toBe(true)
    expect(footOf(settled.body)).toBeCloseTo(1, 9)
  })

  it.each([
    { name: '+X', vx: WALK_SPEED, vz: 0, x: 1 - Number(HALF_W), z: 0.5 },
    { name: '-X', vx: -WALK_SPEED, vz: 0, x: Number(HALF_W), z: 0.5 },
    { name: '+Z', vx: 0, vz: WALK_SPEED, x: 0.5, z: 1 - Number(HALF_W) },
    { name: '-Z', vx: 0, vz: -WALK_SPEED, x: 0.5, z: Number(HALF_W) },
    { name: 'the -X-Z corner', vx: -WALK_SPEED, vz: -WALK_SPEED, x: Number(HALF_W), z: Number(HALF_W) },
  ])('passes the seam between two wall blocks when pressed into $name', ({ vx, vz, x, z }) => {
    const options = withWorld((bx, by, bz) => by <= 0 || bx !== 0 || bz !== 0)
    const footAboveSeam = 3 + 0.01 + Number(HALF_H)

    const stepped = stepBody(bodyAt(x, footAboveSeam, z, vx, -JUMP_SPEED, vz), DT, options, { gravityY: 0 })

    expect(stepped.body.y).toBeCloseTo(footAboveSeam - JUMP_SPEED * Number(DT), 9)
    expect(stepped.body.vy).toBe(-JUMP_SPEED)
    expect(stepped.body.x).toBeCloseTo(x, 9)
    expect(stepped.body.z).toBeCloseTo(z, 9)
    expect(stepped.isGrounded).toBe(false)
  })

  it('lands on a ledge entered in the same step only by stepping up onto it', () => {
    const ledge: SolidPredicate = (bx, by) => by <= 0 || (bx >= 1 && by === 1)
    const falling = bodyAt(0.69, 2.01 + Number(HALF_H), 0.5, 3, -JUMP_SPEED, 0)

    const stepped = stepBody(falling, DT, withWorld(ledge, { stepHeight: STEP_HEIGHT }))
    const blocked = stepBody(falling, DT, withWorld(ledge))

    expect(footOf(stepped.body)).toBeCloseTo(2, 9)
    expect(stepped.body.vx).toBe(3)
    expect(stepped.isGrounded).toBe(true)
    expect(footOf(blocked.body)).toBeLessThan(2)
    expect(blocked.body.x).toBeCloseTo(1 - Number(HALF_W), 9)
    expect(blocked.isGrounded).toBe(false)
  })

  it.each([
    { surface: 'floor', vx: 8, vy: -6, vz: 0 },
    { surface: 'floor', vx: 0, vy: -6, vz: -8 },
    { surface: 'ceiling', vx: 8, vy: 6, vz: 0 },
    { surface: 'ceiling', vx: 0, vy: 6, vz: -8 },
  ])('a small body crossing more than its own width still stops at a flat $surface ($vx, $vz)', ({ vx, vy, vz }) => {
    const half = 0.125
    const isSolid: SolidPredicate = (_bx, by) => by <= 0 || by >= 5
    const options = withWorld(isSolid, { halfHeight: half, halfWidth: half })
    const delta = DeltaTimeSecs(MAX_DELTA_SECS)
    const contact = vy < 0 ? 1 + half : 5 - half

    // Contact comes at 90% of a step, so some offsets leave the old column before reaching the surface.
    const startY = contact - vy * MAX_DELTA_SECS * 6.9
    for (let offset = 0; offset < 1; offset += 0.01) {
      let current = stepBody(bodyAt(offset, startY, offset, vx, vy, vz), delta, options, { gravityY: 0 })
      for (let frame = 0; frame < 12; frame += 1) {
        current = stepBody(current.body, delta, options, { gravityY: 0 })
      }
      expect(Number(current.body.y)).toBeCloseTo(contact, 9)
      expect(current.body.vx).toBe(vx)
      expect(current.body.vz).toBe(vz)
    }
  })
})

// ---------------------------------------------------------------------------
// RESTING CONTACT — physics-resting-contact-is-not-a-collision (P-6)
// ---------------------------------------------------------------------------

describe('resting contact', () => {
  it('a body lands in exactly the state test/coordinates.test.ts documents', () => {
      // The counterexample the coordinate property test found: surfaceY = 1,
      // halfHeight = 0.05. `intersects` IS true, `isRestingOn` is true, and the
      // penetration is a positive number smaller than 1e-15. The resolver has
      // to land the body in that state and leave it there — the epsilon is in
      // the PREDICATE, and `floorTop + halfHeight` is written out exactly, with
      // nothing added to lift the body clear.
      const halfHeight = HalfHeight(0.05)
      const standingFoot = unwrap(standingPlaneAbove(BlockAxis(1)))
      const standingCentre = unwrap(centreOfFoot(standingFoot, halfHeight))
      const options = withWorld(groundUpTo(1), { halfHeight })
      const falling: BodyInput = {
        kind: 'dynamic',
        x: 0.5,
        y: standingCentre,
        z: 0.5,
        vx: 0,
        vy: 0,
        vz: 0,
      }

      const landed = stepBody(falling, DT, options).body
      const box = unwrap(entityAABB(landed.x, landed.y, landed.z, HALF_W, halfHeight))
      const block = unwrap(blockAABB(BlockAxis(0), BlockAxis(1), BlockAxis(0)))

      expect(landed.y).toBe(standingCentre)
      expect(intersects(box, block)).toBe(true)
      expect(isRestingOn(box, block)).toBe(true)
      const penetration = unwrap(penetrationY(box, block))
      expect(penetration).toBeGreaterThan(0)
      expect(penetration).toBeLessThan(1e-15)
  })

  it('a resting body does not drift by one ulp per frame, for a thousand frames', () => {
      // The failure this rules out is the one design-notes P-6 describes: a
      // resolver that treats the ~2e-16 resting overlap as a collision pushes
      // the body up by that much every frame. Exact equality, not toBeCloseTo:
      // a drift of one ulp per frame is invisible to any tolerance and visible
      // in a save file after an hour.
      const options = withWorld(groundUpTo(63))
      let body = standingOn(63)

      for (let frame = 0; frame < 1000; frame += 1) {
        const stepped = stepBody(body, DT, options)
        expect(stepped.body.y).toBe(restingCentre(63))
        expect(stepped.body.vy).toBe(0)
        expect(stepped.isGrounded).toBe(true)
        body = stepped.body
      }
  })

  it('resolving is a fixed point: a resolved body resolves to itself, bit for bit', () => {
      // Idempotence is what says the resolver has no opinion left to act on.
      // Compare values structurally: object key insertion order is not state.
      // `isGrounded` is part of it, and it is the part that costs something:
      // taking it from the Y phase, as the reference does (`isGrounded = true`
      // beside the ground clamp), makes the first answer true and the second
      // false for the same body in the same place. The generator has to land
      // bodies for that to show, which is why it integrates first — a body
      // resolved from the air has nothing to clamp and would agree either way.
      fc.assert(
        fc.property(
          fc.double({ min: -0.05, max: 2, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -12, max: 4, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -8, max: 8, noNaN: true, noDefaultInfinity: true }),
          (height, vy, vx) => {
            const options = withWorld(groundUpTo(63))
            const start = standingOn(63, { y: CentreY(restingCentre(63) + height), vy, vx })
            const once = resolveBody(integrateBody(start, DT), DT, options)
            const twice = resolveBody(once.body, DT, options)
            return isDeepStrictEqual(once, twice)
          },
        ),
        { numRuns: 300 },
      )
  })

  it('PROPERTY: no phase moves a body further than that phase can justify', () => {
      // The bound that keeps a correction from becoming a teleport, and the
      // only thing standing between the two horizontal phases and the inside
      // corner: a face already BEHIND the body is not one it came in through,
      // and resolving against it would move the body further than its own
      // width. Vertically the bound is the distance actually travelled plus
      // whatever step height was injected — which is the same statement as "a
      // wall is not a floor", made quantitative.
      fc.assert(
        fc.property(
          fc.double({ min: 63.5, max: 68, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -0.5, max: 2.5, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -12, max: 12, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -12, max: 12, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -12, max: 12, noNaN: true, noDefaultInfinity: true }),
          (y, x, vx, vy, vz) => {
            // Terrain with an inside corner and an overhang to aim at.
            const options = withWorld(
              (bx, by, bz) => by <= 63 || (by <= 66 && (bx === 1 || bz === 1)) || (by === 67 && bx === 0),
            )
            const body: BodyInput = { kind: 'dynamic', x, y: CentreY(y), z: 0.5, vx, vy, vz }
            const resolved = resolveBody(body, DT, options).body

            const horizontalBound = 2 * HALF_W + CONTACT_EPSILON
            const verticalBound = Math.abs(vy) * DT + CONTACT_EPSILON
            return (
              Math.abs(resolved.x - body.x) <= horizontalBound &&
              Math.abs(resolved.z - body.z) <= horizontalBound &&
              Math.abs(resolved.y - body.y) <= verticalBound
            )
          },
        ),
        { numRuns: 500 },
      )
  })
})

// ---------------------------------------------------------------------------
// ZERO PENETRATION — plan.md §3.4
// ---------------------------------------------------------------------------

describe('zero penetration', () => {
  const heightAt = (heights: ReadonlyArray<number>, index: number): number => {
    const height = heights[index]
    if (height === undefined) {
      throw new Error(`heightmap has no column ${index}`)
    }
    return height
  }

  /**
   * A periodic heightmap: column (bx, bz) is solid up to `heights[...]`. Infinite
   * in both directions so a body can never walk off the edge of the data, and
   * always solid far below so it can never fall out of the world.
   */
  const heightmapWorld =
    (heights: ReadonlyArray<number>): SolidPredicate =>
    (bx, by, bz) => {
      const index = (((bx * 7 + bz * 13) % heights.length) + heights.length) % heights.length
      return by <= heightAt(heights, index)
    }

  it('PROPERTY: a body walking over broken terrain never ends a step inside a block', () => {
      // The invariant is INDUCTIVE — the resolver maintains "not penetrating",
      // it does not establish it (see domain/resolve.ts on the precondition) —
      // so the body starts in the air and every step is checked, not just the
      // last one.
      fc.assert(
        fc.property(
          fc.array(fc.integer({ min: 60, max: 64 }), { minLength: 3, maxLength: 8 }),
          fc.double({ min: -6, max: 6, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -6, max: 6, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: MIN_DELTA_SECS, max: MAX_DELTA_SECS, noNaN: true, noDefaultInfinity: true }),
          (heights, vx, vz, rawDelta) => {
            const isSolid = heightmapWorld(heights)
            const options = withWorld(isSolid)
            const delta = DeltaTimeSecs(rawDelta)
            let body: BodyInput = { kind: 'dynamic', x: 0.5, y: CentreY(70), z: 0.5, vx, vy: 0, vz }

            for (let frame = 0; frame < 60; frame += 1) {
              body = stepBody(body, delta, options).body
              if (penetratesSomething(body, isSolid)) {
                return false
              }
            }
            return true
          },
        ),
        { numRuns: 200 },
      )
  })

  it('PROPERTY: a body dropped from any height lands on the floor and never below it', () => {
      fc.assert(
        fc.property(
          fc.double({ min: 0.01, max: 20, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: MIN_DELTA_SECS, max: MAX_DELTA_SECS, noNaN: true, noDefaultInfinity: true }),
          (dropHeight, rawDelta) => {
            const options = withWorld(groundUpTo(0))
            const delta = DeltaTimeSecs(rawDelta)
            const floorCentre = restingCentre(0)
            let body = standingOn(0, { y: CentreY(restingCentre(0) + dropHeight) })

            // Long enough to fall 20 blocks even at the smallest legal delta.
            for (let frame = 0; frame < 2500; frame += 1) {
              const resolution = stepBody(body, delta, options)
              body = resolution.body
              if (body.y < floorCentre - CONTACT_EPSILON) {
                return false
              }
              if (resolution.isGrounded && body.y === floorCentre && body.vy === 0) {
                const confirmation = stepBody(body, delta, options)
                return confirmation.isGrounded && isDeepStrictEqual(confirmation.body, body)
              }
            }
            return false
          },
        ),
        { numRuns: 60 },
      )
  })

  it('TUNNELLING: a body arriving at terminal velocity on the largest legal step is still caught', () => {
      // The worst case the delta cap permits: |TERMINAL_VELOCITY_Y| * 0.05 =
      // 1.6 blocks in one step, against a body 1.8 tall. The floor's top face
      // ends up inside the box, which is the whole reason those two numbers are
      // tied together (design-notes P-5).
      const options = withWorld(groundUpTo(63))
      const dropped = standingOn(63, {
        y: CentreY(restingCentre(63) + maxFallPerStep(MAX_DELTA_SECS) - 0.1),
        vy: TERMINAL_VELOCITY_Y,
      })

      const stepped = stepBody(dropped, DeltaTimeSecs(MAX_DELTA_SECS), options)

      expect(stepped.body.y).toBe(restingCentre(63))
      expect(stepped.body.vy).toBe(0)
      expect(stepped.isGrounded).toBe(true)
  })

  it('the horizontal speed that breaks discrete resolution is far above anything the game moves at', () => {
      // Discrete resolution is the choice this resolver makes (see the file
      // header). Its price is a speed limit, and this is the inequality that
      // says the game is nowhere near it. Asserted as a derivation so that
      // changing the delta cap, the body width or the movement speed fails here
      // rather than in a bug report about falling through walls.
      const limit = maxSpeedWithoutTunnelling(HALF_W, 1, MAX_DELTA_SECS)

      expect(limit).toBeCloseTo(32, 12)
      expect(REFERENCE_TOP_SPEED).toBeLessThan(limit / 4)
      // Vertically the tighter of the two bounds is the body-height one that
      // integrate.test.ts already asserts; terminal velocity is inside both.
      expect(Math.abs(TERMINAL_VELOCITY_Y)).toBeLessThan(maxSpeedWithoutTunnelling(Number(HALF_H), 1, MAX_DELTA_SECS))
  })
})

// ---------------------------------------------------------------------------
// ENERGY — plan.md §3.4
// ---------------------------------------------------------------------------

describe('energy', () => {
  it('PROPERTY: a step never increases a body’s energy', () => {
      // Kinetic plus potential, per unit mass. Every path through the resolver
      // either zeroes a velocity component or moves the body back the way it
      // came, and the Y phase can only lift a body by as far as it just fell —
      // so the resolved height is never above the height the step started at.
      // A resolver that pushed out by penetration depth plus a safety margin,
      // or that snapped to the nearest surface either way, would fail this.
      fc.assert(
        fc.property(
          fc.double({ min: 64, max: 80, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -8, max: 8, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -20, max: 20, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: -8, max: 8, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: MIN_DELTA_SECS, max: MAX_DELTA_SECS, noNaN: true, noDefaultInfinity: true }),
          (y, vx, vy, vz, rawDelta) => {
            const options = withWorld((bx, by, bz) => by <= 63 || (by <= 70 && bx === 2 && bz === 0))
            const delta = DeltaTimeSecs(rawDelta)
            let body: BodyInput = { kind: 'dynamic', x: 0.5, y: CentreY(y), z: 0.5, vx, vy, vz }

            for (let frame = 0; frame < 40; frame += 1) {
              const before = energyOf(body)
              body = stepBody(body, delta, options).body
              if (energyOf(body) > before + 1e-9) {
                return false
              }
            }
            return true
          },
        ),
        { numRuns: 200 },
      )
  })

  it('a bouncing-height regression: a body dropped repeatedly never ends up higher than it started', () => {
      const options = withWorld(groundUpTo(63))
      const start = standingOn(63, { y: CentreY(restingCentre(63) + 10) })
      let body = start

      for (let frame = 0; frame < 500; frame += 1) {
        body = stepBody(body, DT, options).body
        expect(body.y).toBeLessThanOrEqual(start.y)
      }
      expect(body.y).toBe(restingCentre(63))
  })

  it('stepping up is the one path that adds energy — which is why the height is injected', () => {
      // Honest exception, stated rather than hidden. A step-up is a lift: the
      // body gains `g * stepHeight` of potential energy out of nothing, because
      // it is a gameplay affordance and not a collision response. It is opt-in
      // and defaults to zero for exactly this reason (docs/design-notes.md P-9).
      const isSlab = (bx: number, by: number): boolean => bx === 1 && by === 1
      const options = withWorld((bx, by) => by === 0 || isSlab(bx, by), {
        blockPropertiesAt: (bx, by, _bz) => {
          if (isSlab(bx, by)) {
            return propertiesFor('slab')
          }
          if (by === 0) {
            return FULL_BLOCK_PROPERTIES
          }
          return null
        },
        stepHeight: 0.6,
      })
      const walking = standingOn(0, { x: 0.85, vx: REFERENCE_TOP_SPEED })

      const stepped = stepBody(walking, DT, options)

      expect(energyOf(stepped.body)).toBeGreaterThan(energyOf(walking))
      // And with no step height it does not.
      const withoutStepUp = stepBody(walking, DT, { ...options, stepHeight: BlockLength(0) })
      expect(energyOf(withoutStepUp.body)).toBeLessThanOrEqual(energyOf(walking))
  })
})

// ---------------------------------------------------------------------------
// DETERMINISM AND ORDER-INDEPENDENCE — plan.md §3.4
// ---------------------------------------------------------------------------

describe('determinism', () => {
  const world = withWorld(groundUpTo(63))
  const crowd: ReadonlyArray<Body> = [
    standingOn(63, { x: 0.5, vx: 3 }),
    standingOn(63, { x: 4.5, y: CentreY(restingCentre(63) + 6), vy: -12 }),
    standingOn(63, { kind: 'static', x: 8.5 }),
    standingOn(63, { kind: 'kinematic', x: 12.5, vy: 4 }),
    standingOn(63, { x: 16.5, vz: -5 }),
  ]
  const crowdAt = (index: number): Body => {
    const body = crowd[index]
    if (body === undefined) {
      throw new Error(`crowd has no body at ${index}`)
    }
    return body
  }

  it('resolving the same world twice gives the same answer', () => {
      expect(resolveWorld(crowd, DT, world)).toStrictEqual(resolveWorld(crowd, DT, world))
      expect(stepWorld(crowd, DT, world)).toStrictEqual(stepWorld(crowd, DT, world))
  })

  it('is order-independent: bodies collide with blocks, never with each other', () => {
      // The same claim test/integrate.test.ts makes about integration, extended
      // to resolution. It holds for a structural reason rather than a numerical
      // one — `resolveWorld` is a map — and the test is here so that adding
      // entity-entity collision has to break something visible.
      const reversed = resolveWorld([...crowd].reverse(), DT, world)
      expect([...reversed].reverse()).toStrictEqual(resolveWorld(crowd, DT, world))

      const steppedReversed = stepWorld([...crowd].reverse(), DT, world)
      expect([...steppedReversed].reverse()).toStrictEqual(stepWorld(crowd, DT, world))
  })

  it('PROPERTY: the answer does not depend on where a body sits in the array', () => {
      fc.assert(
        fc.property(fc.shuffledSubarray([0, 1, 2, 3, 4], { minLength: 5 }), (order) => {
          const permuted = order.map((index) => crowdAt(index))
          const resolvedTogether = resolveWorld(permuted, DT, world)
          // `stepWorld` is checked here rather than only above because the
          // reversal test cannot see it. That test probes with `reverse()` and
          // compares a reversed answer, so a `reverse()` INSIDE the map cancels
          // out and it stays green — the one permutation it is blind to is the
          // one it uses. This asks the positional question directly: entry
          // `position` is the answer for the body at that position and for no
          // other, which is what "is a map" means and what a caller pairing
          // resolutions back to its own body list depends on.
          const steppedTogether = stepWorld(permuted, DT, world)
          return order.every((index, position) => {
            const alone = resolveWorld([crowdAt(index)], DT, world).at(0)
            const steppedAlone = stepWorld([crowdAt(index)], DT, world).at(0)
            if (alone === undefined || steppedAlone === undefined) {
              throw new Error('resolving a one-body list must return exactly one resolution')
            }
            return (
              JSON.stringify(resolvedTogether[position]) === JSON.stringify(alone) &&
              JSON.stringify(steppedTogether[position]) === JSON.stringify(steppedAlone)
            )
          })
        }),
        { numRuns: 100 },
      )
  })

  it('never moves a static or kinematic body, but still answers whether it is grounded', () => {
      // `integrateBody` leaves them alone for the same reason: their motion is
      // authored elsewhere. Grounded is a question about the world, though, so
      // it is answered for them too.
      const options = withWorld(groundUpTo(63))
      for (const kind of ['static', 'kinematic'] as const) {
        const resting = standingOn(63, { kind, vy: -20 })
        const airborne = standingOn(63, { kind, y: CentreY(restingCentre(63) + 20) })

        expect(resolveBody(resting, DT, options).body).toStrictEqual(resting)
        expect(resolveBody(resting, DT, options).isGrounded).toBe(true)
        expect(resolveBody(airborne, DT, options).isGrounded).toBe(false)
      }
  })
})

// ---------------------------------------------------------------------------
// THE WORLD IS A CALLBACK — physics-no-block-id-name-checks (P-8)
// ---------------------------------------------------------------------------

describe('solidity is injected, never derived from a block id', () => {
  it('only asks about cells the body could touch', () => {
      // design-notes P-8 asks for exactly this: that the coordinates handed to
      // the callback stay inside the box being asked about. A resolver that
      // scanned a chunk, or that probed a fixed radius, would be reaching for
      // world knowledge it is not allowed to have — and would cost the caller a
      // chunk lookup per frame per body.
      //
      // One cell BELOW the body is expected and is not slack: it is the support
      // probe, which has to look at the block the feet are standing on top of.
      const asked: Array<readonly [number, number, number]> = []
      const options = withWorld((bx, by, bz) => {
        asked.push([bx, by, bz])
        return by <= 63
      })
      const body = standingOn(63, { x: 0.5, z: 0.5, vx: 2, vz: -2 })

      stepBody(body, DT, options)

      expect(asked.length).toBeGreaterThan(0)
      for (const [bx, by, bz] of asked) {
        expect(bx).toBeGreaterThanOrEqual(-1)
        expect(bx).toBeLessThanOrEqual(1)
        expect(bz).toBeGreaterThanOrEqual(-1)
        expect(bz).toBeLessThanOrEqual(1)
        expect(by).toBeGreaterThanOrEqual(62)
        expect(by).toBeLessThanOrEqual(66)
      }
  })

  it('kernel block properties select slab geometry without changing neighboring full blocks', () => {
      // The resolver reads the kernel's collision shape directly. A caller
      // only supplies a state-specific blockShapeAt when the kernel property
      // is not enough to describe the actual geometry.
      const options = withWorld(groundUpTo(63), {
        blockPropertiesAt: (bx, by, _bz) => {
          if (by === 63 && bx === 0) {
            return propertiesFor('slab')
          }
          if (by <= 63) {
            return FULL_BLOCK_PROPERTIES
          }
          return null
        },
      })
      let overSlab = standingOn(63, { x: 0.5, y: restingCentre(63) })
      for (let frame = 0; frame < 40; frame += 1) {
        overSlab = stepBody(overSlab, DT, options).body
      }

      // Falls the extra half block onto the slab's top face rather than the
      // cell's, and settles there.
      expect(overSlab.y).toBe(63.5 + Number(HALF_H))
      expect(resolveBody(overSlab, DT, options).isGrounded).toBe(true)

      // The neighbouring column is a full cube, and standing on it is unchanged.
      const overCube = standingOn(63, { x: 1.5 })
      expect(stepBody(overCube, DT, options).body.y).toBe(restingCentre(63))
  })

  it('the same geometry with a different predicate gives a different answer, and no ids are involved', () => {
      // What passability means is the caller's business. mc-physics sees a
      // boolean. This is the design the reference got wrong by hand-maintaining
      // PASSABLE_BLOCK_IDS, which shipped with leaves in it and let players
      // fall through tree canopies (block-collision-predicates.ts:16-42).
      const solid = withWorld(groundUpTo(63))
      const passable = withWorld(() => false)
      const body = standingOn(63, { vy: -2 })

      expect(stepBody(body, DT, solid).isGrounded).toBe(true)
      expect(stepBody(body, DT, passable).isGrounded).toBe(false)
      expect(stepBody(body, DT, passable).body.y).toBeLessThan(restingCentre(63))
  })
})

// ---------------------------------------------------------------------------
// FR-009: BOUNCE (SLIME / BED)
// ---------------------------------------------------------------------------

describe('bounce (FR-009)', () => {
  // gravityY is pinned to 0 in the exact-value cases below so the reflected
  // velocity is a clean function of the incoming vy and bounciness alone —
  // with real gravity, integrate runs before resolve (file header on
  // integrate.ts), so the impact velocity resolveVertical actually sees
  // already includes this frame's g*dt and the expected number would have to
  // account for it too.

  it('reflects downward velocity scaled by bounciness on a genuine floor impact', () => {
      const options = withWorld(groundUpTo(63), { bouncinessAt: () => 0.5 })
      const falling = standingOn(63, { y: CentreY(restingCentre(63) + 0.05), vy: -5 })

      const stepped = stepBody(falling, DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.y).toBe(restingCentre(63))
      expect(stepped.body.vy).toBeCloseTo(2.5, 12)
      expect(stepped.isGrounded).toBe(false)
  })

  it('samples bounciness at the block cell actually contacted', () => {
      const seen: Array<readonly [number, number, number]> = []
      const options = withWorld(groundUpTo(63), {
        bouncinessAt: (bx, by, bz) => {
          seen.push([bx, by, bz])
          return 0.5
        },
      })
      const falling = standingOn(63, { y: CentreY(restingCentre(63) + 0.05), vy: -5 })

      stepBody(falling, DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(seen).toContainEqual([0, 63, 0])
  })

  it('IDENTITY: bounciness 0 is bit-identical to no bounciness option at all', () => {
      const withZero = withWorld(groundUpTo(63), { bouncinessAt: () => 0 })
      const withoutOption = withWorld(groundUpTo(63))
      const falling = standingOn(63, { y: CentreY(restingCentre(63) + 0.05), vy: -5 })

      expect(stepBody(falling, DT, withZero)).toStrictEqual(stepBody(falling, DT, withoutOption))
  })

  it('clamps a bounciness above 1 to 1, so a bounce never gains energy over a perfectly elastic one', () => {
      const options = withWorld(groundUpTo(63), { bouncinessAt: () => 5 })
      const falling = standingOn(63, { y: CentreY(restingCentre(63) + 0.05), vy: -5 })

      const stepped = stepBody(falling, DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.vy).toBeCloseTo(5, 12)
  })

  it('does not bounce a resting body: zero incoming velocity has nothing to reflect', () => {
      // gravityY: BlocksPerSecondSquared(0) as well — with real gravity a "resting" vy: 0 body is
      // nudged to a small negative velocity by this very frame's integration
      // before resolveVertical ever sees it (the same mechanism that lets a
      // resting body re-clamp to the floor every frame), which would make
      // this indistinguishable from a genuine downward impact. The guard
      // under test is against exactly-zero incoming velocity, so gravity is
      // held at 0 to present exactly that.
      const options = withWorld(groundUpTo(63), { bouncinessAt: () => 1 })
      const resting = standingOn(63)

      const stepped = stepBody(resting, DT, options, { gravityY: BlocksPerSecondSquared(0) })

      expect(stepped.body.vy).toBe(0)
      expect(stepped.isGrounded).toBe(true)
  })

  it('does not affect a ceiling collision', () => {
      const options = withWorld((_bx, by) => by === 0 || by === 3, { bouncinessAt: () => 1 })
      const jumping = standingOn(0, { y: CentreY(3 - Number(HALF_H) - 0.01), vy: 8 })

      const stepped = stepBody(jumping, DT, options)

      expect(stepped.body.y).toBe(3 - Number(HALF_H))
      expect(stepped.body.vy).toBe(0)
      expect(stepped.isGrounded).toBe(false)
  })

  it('does not affect horizontal collisions', () => {
      const options = withWorld((bx, by) => by === 0 || (bx === 1 && by === 1), { bouncinessAt: () => 1 })
      const walking = standingOn(0, { x: 0.85, vx: REFERENCE_TOP_SPEED })

      const stepped = stepBody(walking, DT, options)

      expect(stepped.body.x).toBe(1 - HALF_W)
      expect(stepped.body.vx).toBe(0)
  })

  it('PROPERTY: repeated bounces off real gravity never leave a dropped body higher than it started', () => {
      // A natural multi-frame fall, matching the style of the existing
      // 'energy' describe block above, rather than an artificially placed
      // single-frame gap: an arbitrary (gap, velocity) pair fed straight into
      // one resolveVertical call can make the discrete "impact velocity"
      // (this frame's post-gravity vy, per the integrate-then-resolve order)
      // overstate the true contact speed for the actual, much smaller gap —
      // which is a property of the one-step gap/reach approximation itself,
      // not of bounce specifically. A body that actually fell there frame by
      // frame never presents that mismatch.
      fc.assert(
        fc.property(
          fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: 1, max: 10, noNaN: true, noDefaultInfinity: true }),
          (bounciness, dropHeight) => {
            const options = withWorld(groundUpTo(63), { bouncinessAt: () => bounciness })
            const start = standingOn(63, { y: CentreY(restingCentre(63) + dropHeight) })
            let body = start
            const stateKey = (state: Body): string =>
              `${state.x},${state.y},${state.z},${state.vx},${state.vy},${state.vz}`
            const seen = new Set([stateKey(start)])
            for (let frame = 0; frame < 500; frame += 1) {
              body = stepBody(body, DT, options).body
              if (body.y > start.y + 1e-6) {
                return false
              }
              // In this fixed world, a repeated state repeats forever; every state in that cycle was checked.
              const key = stateKey(body)
              if (seen.has(key)) return true
              seen.add(key)
            }
            return true
          },
        ),
        { numRuns: 200 },
      )
  })

  it('PROPERTY: on the frame a genuine downward floor impact is resolved, bounciness > 0 leaves the body moving away from the surface', () => {
      // MUTATION-CAUGHT: the "never higher than it started" property above
      // stays green even if the reflection in resolve-axis.ts
      // (`velocity: -state.velocity * bounciness`) loses its negation — a
      // body that never bounces also never rises above where it started, so
      // that property cannot tell "no reflection" from "correct reflection".
      // This asks the one-sided question directly: bouncinessAt is invoked
      // (in resolveVertical) if and only if a genuine downward floor impact
      // was just resolved, so using it as a marker isolates exactly the
      // frame the reflection must have fired on, and checks vy on that frame
      // is positive rather than merely non-increasing in energy.
      fc.assert(
        fc.property(
          fc.double({ min: 0.05, max: 1, noNaN: true, noDefaultInfinity: true }),
          fc.double({ min: 0.5, max: 6, noNaN: true, noDefaultInfinity: true }),
          (bounciness, dropHeight) => {
            let contactThisFrame = false
            const options = withWorld(groundUpTo(63), {
              bouncinessAt: () => {
                contactThisFrame = true
                return bounciness
              },
            })
            let body = standingOn(63, { y: CentreY(restingCentre(63) + dropHeight) })
            let observedContact = false
            let vyAfterContact = 0

            for (let frame = 0; frame < 500 && !observedContact; frame += 1) {
              contactThisFrame = false
              body = stepBody(body, DT, options).body
              if (contactThisFrame) {
                observedContact = true
                vyAfterContact = body.vy
              }
            }

            return observedContact && vyAfterContact > 0
          },
        ),
        { numRuns: 200 },
      )
  })
})

describe('invalid result propagation', () => {
  it('returns a failure for inverted local geometry through each resolver entry point', () => {
    const invalidShape = localShape({ minX: 0.75, maxX: 0.25, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
    const options = withWorld(() => false, { blockShapeAt: () => invalidShape })
    const body = bodyAt(0.5, 10, 0.5, 0, -1)

    expect(Result.isFailure(resolveBodyResult(body, DT, options))).toBe(true)
    expect(Result.isFailure(resolveWorldResult([body], DT, options))).toBe(true)
    expect(Result.isFailure(stepBodyResult(body, DT, options))).toBe(true)
    expect(Result.isFailure(stepWorldResult([body], DT, options))).toBe(true)
  })

  it('propagates block-property lookup failures through collision resolution', () => {
    const invalidCoordinate = BlockAxis.result(Number.NaN)
    if (Result.isSuccess(invalidCoordinate)) throw new Error('Expected an invalid block coordinate')
    const failure = invalidCoordinate.failure
    const options: ResolveOptions = {
      halfWidth: BlockLength(Number(HALF_W)),
      halfHeight: HalfHeight(Number(HALF_H)),
      environment: EMPTY_ENVIRONMENT,
      blockPropertiesAt: () => Result.fail(failure),
    }
    const result = resolveBodyResult(bodyAt(0.5, 10, 0.5, 0, -1), DT, options)

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure).toBe(failure)
  })

  it('rejects non-positive half-width and negative step-height at the resolver boundary', () => {
    const body = bodyAt(0.5, 10, 0.5)
    const nonPositiveWidth = withWorld(() => false, { halfWidth: 0 })
    const negativeStepHeight = withWorld(() => false, { stepHeight: -0.1 })

    expect(Result.isFailure(resolveBodyResult(body, DT, nonPositiveWidth))).toBe(true)
    expect(Result.isFailure(resolveWorldResult([], DT, nonPositiveWidth))).toBe(true)
    expect(Result.isFailure(stepBodyResult(body, DT, negativeStepHeight))).toBe(true)
    expect(Result.isFailure(stepWorldResult([], DT, negativeStepHeight))).toBe(true)
  })

  it('returns a failure when the tunnelling speed calculation divides by zero', () => {
    const invalidSpeed = maxSpeedWithoutTunnellingResult(
      BlockLength(1),
      BlockLength(1),
      DeltaTimeSecs(0),
    )

    expect(Result.isFailure(invalidSpeed)).toBe(true)
  })
})


describe('resolver Result boundary coverage', () => {
  it('rejects branded coordinate and axis inputs at shape, support, and axis boundaries', () => {
    const options = withWorld(() => false, { halfWidth: 0.3, halfHeight: 0.25 })
    expect(Result.isFailure(blockShapesAtResult(options, Number.NaN, 0, 0))).toBe(true)
    expect(Result.isFailure(blockShapesAtResult(options, 0, Number.MAX_SAFE_INTEGER + 10, 0))).toBe(true)
    expect(Result.isFailure(blockShapesAtResult(options, 0, 0, Number.MAX_SAFE_INTEGER + 10))).toBe(true)

    const invalidBox = {
      minX: Number.MAX_SAFE_INTEGER + 10,
      maxX: Number.MAX_SAFE_INTEGER + 10,
      minY: 0,
      maxY: 0,
      minZ: 0,
      maxZ: 0,
    }
    expect(Result.isFailure(forEachCollidingBlockResult(
      options,
      // @ts-expect-error -- malformed coordinates exercise resolver validation.
      invalidBox,
      () => undefined,
    ))).toBe(true)
    expect(Result.isFailure(isSupportedResult(
      options,
      // @ts-expect-error -- malformed coordinates exercise resolver validation.
      invalidBox,
    ))).toBe(true)

    const box = boxOf({ kind: 'dynamic', x: 0.5, y: 0.5, z: 0.5, vx: 0, vy: 0, vz: 0 }, HalfHeight(0.25), BlockLength(0.3))
    const invalidState = {
      blocked: false,
      position: Number.NaN,
      velocity: BlocksPerSecond(1),
    }
    expect(Result.isFailure(clampAxisResult(
      // @ts-expect-error -- malformed position exercises resolver validation.
      invalidState,
      box.minX,
      box.maxX,
      options.halfWidth,
      options,
      box,
      {
        nearFace: (block) => block.minX,
        farFace: (block) => block.maxX,
        positionResult: PositionAxis.result,
      },
    ))).toBe(true)
    expect(Result.isFailure(resolveVerticalResult(options, box, {
      blocked: false,
      position: CentreY(0.5),
      // @ts-expect-error -- malformed velocity exercises resolver validation.
      velocity: Number.NaN,
    }, DT))).toBe(true)
    expect(Result.isFailure(resolveVerticalResult(options, box, {
      blocked: false,
      position: CentreY(0.5),
      velocity: BlocksPerSecond(-1),
    },
    // @ts-expect-error -- malformed delta exercises resolver validation.
    Number.NaN))).toBe(true)
    expect(Result.isFailure(resolveVerticalResult(options, box, {
      blocked: false,
      position: CentreY(0.5),
      velocity: BlocksPerSecond(-Number.MAX_VALUE),
    }, DeltaTimeSecs(2)))).toBe(true)
    expect(Result.isFailure(resolveVerticalResult(options, box, {
      blocked: false,
      position: CentreY(0.5),
      velocity: BlocksPerSecond(Number.MAX_VALUE),
    }, DeltaTimeSecs(2)))).toBe(true)
  })

  it('rejects a floor contact whose resolved centre overflows', () => {
    const largeFloor = localShape({
      minX: 0,
      minY: 0,
      minZ: 0,
      maxX: 1,
      maxY: Number.MAX_VALUE * 0.85,
      maxZ: 1,
    })
    const options = withWorld(() => false, {
      halfHeight: Number.MAX_VALUE * 0.85,
      blockShapeAt: (_bx, by) => by === 0 ? largeFloor : null,
    })
    const box = boxOf({ kind: 'dynamic', x: 0.5, y: 0.5, z: 0.5, vx: 0, vy: 0, vz: 0 }, HalfHeight(0.25), BlockLength(0.3))

    expect(Result.isFailure(resolveVerticalResult(options, box, {
      blocked: false,
      position: CentreY(0.5),
      velocity: BlocksPerSecond(-Number.MAX_VALUE * 0.45),
    }, DeltaTimeSecs(2)))).toBe(true)
  })

  it('clamps both horizontal directions and resolves downward floors and upward ceilings', () => {
    const box = boxOf({ kind: 'dynamic', x: 0.5, y: 0.5, z: 0.5, vx: 0, vy: 0, vz: 0 }, HalfHeight(0.25), BlockLength(0.3))
    const positiveWall = localShape({ minX: 0.7, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
    const positiveOptions = withWorld(() => false, {
      halfWidth: 0.3,
      halfHeight: 0.25,
      blockShapeAt: () => positiveWall,
    })
    const positive = unwrap(clampAxisResult(
      { blocked: false, position: PositionAxis(0.5), velocity: BlocksPerSecond(1) },
      box.minX,
      box.maxX,
      positiveOptions.halfWidth,
      positiveOptions,
      box,
      {
        nearFace: (block) => block.minX,
        farFace: (block) => block.maxX,
        positionResult: PositionAxis.result,
      },
    ))
    expect(positive.blocked).toBe(true)
    expect(positive.position).toBeCloseTo(0.4)
    expect(positive.velocity).toBe(0)

    const negativeWall = localShape({ minX: 0, maxX: 0.3, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
    const negativeOptions = withWorld(() => false, {
      halfWidth: 0.3,
      halfHeight: 0.25,
      blockShapeAt: () => negativeWall,
    })
    const negative = unwrap(clampAxisResult(
      { blocked: false, position: PositionAxis(0.5), velocity: BlocksPerSecond(-1) },
      box.minX,
      box.maxX,
      negativeOptions.halfWidth,
      negativeOptions,
      box,
      {
        nearFace: (block) => block.minX,
        farFace: (block) => block.maxX,
        positionResult: PositionAxis.result,
      },
    ))
    expect(negative.blocked).toBe(true)
    expect(negative.position).toBeCloseTo(0.6)
    expect(negative.velocity).toBe(0)

    const fullBlock = localShape({ minX: 0, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
    const floorOptions = withWorld(() => false, {
      halfWidth: 0.3,
      halfHeight: 1,
      blockShapeAt: (_bx, by) => by === 1 ? fullBlock : null,
    })
    const floor = unwrap(resolveVerticalResult(floorOptions, boxOf({
      kind: 'dynamic', x: 0.5, y: 2.9, z: 0.5, vx: 0, vy: -4, vz: 0,
    }, HalfHeight(1), BlockLength(0.3)), {
      blocked: false,
      position: CentreY(2.9),
      velocity: BlocksPerSecond(-4),
    }, DT))
    expect(floor).toMatchObject({ blocked: true, position: 3, velocity: 0 })

    const ceilingOptions = withWorld(() => false, {
      halfWidth: 0.3,
      halfHeight: 1,
      blockShapeAt: (_bx, by) => by === 2 ? fullBlock : null,
    })
    const ceiling = unwrap(resolveVerticalResult(ceilingOptions, boxOf({
      kind: 'dynamic', x: 0.5, y: 1.1, z: 0.5, vx: 0, vy: 4, vz: 0,
    }, HalfHeight(1), BlockLength(0.3)), {
      blocked: false,
      position: CentreY(1.1),
      velocity: BlocksPerSecond(4),
    }, DT))
    expect(ceiling).toMatchObject({ blocked: true, position: 1, velocity: 0 })
  })

  it('propagates shape and dimension failures through horizontal, support, and step resolution', () => {
    const invalidShape = localShape({ minX: 0.75, maxX: 0.25, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
    const invalidShapeOptions = withWorld(() => false, {
      halfWidth: 0.3,
      halfHeight: 0.5,
      stepHeight: 0.5,
      blockShapeAt: () => invalidShape,
    })
    const horizontalBody = bodyAt(0.5, 1.5, 0.5, 1, 0, 0)
    expect(Result.isFailure(resolveBodyResult(horizontalBody, DT, invalidShapeOptions))).toBe(true)
    const invalidShapeBox = boxOf(
      { kind: 'dynamic', x: 0.5, y: 1.5, z: 0.5, vx: 0, vy: 0, vz: 0 },
      HalfHeight(0.5),
      BlockLength(0.3),
    )
    expect(Result.isFailure(clampAxisResult(
      { blocked: false, position: PositionAxis(0.5), velocity: BlocksPerSecond(-1) },
      invalidShapeBox.minX,
      invalidShapeBox.maxX,
      invalidShapeOptions.halfWidth,
      invalidShapeOptions,
      invalidShapeBox,
      {
        nearFace: (block) => block.minX,
        farFace: (block) => block.maxX,
        positionResult: PositionAxis.result,
      },
    ))).toBe(true)
    expect(Result.isFailure(resolveVerticalResult(invalidShapeOptions, invalidShapeBox, {
      blocked: false,
      position: CentreY(1.5),
      velocity: BlocksPerSecond(-1),
    }, DT))).toBe(true)
    expect(Result.isFailure(resolveVerticalResult(invalidShapeOptions, invalidShapeBox, {
      blocked: false,
      position: CentreY(1.5),
      velocity: BlocksPerSecond(1),
    }, DT))).toBe(true)
    expect(Result.isFailure(resolveBodyResult(bodyAt(0.5, 10, 0.5, 0, 0, 1), DT, invalidShapeOptions))).toBe(true)
    expect(Result.isFailure(stepBodyResult(bodyAt(0.5, 10, 0.5, 100, 0, 0), DT, invalidShapeOptions))).toBe(true)
    expect(Result.isFailure(isSupportedResult(
      invalidShapeOptions,
      boxOf({ kind: 'dynamic', x: 0.5, y: 1.5, z: 0.5, vx: 0, vy: 0, vz: 0 }, HalfHeight(0.5), BlockLength(0.3)),
    ))).toBe(true)

    const stationaryBody = bodyAt(0.5, 1.5, 0.5)
    const blockedX = { blocked: true, position: stationaryBody.x, velocity: stationaryBody.vx }
    const freeZ = { blocked: false, position: stationaryBody.z, velocity: stationaryBody.vz }
    expect(Result.isFailure(tryStepUpResult(
      stationaryBody,
      stationaryBody.y,
      blockedX,
      freeZ,
      BlocksPerSecond(0),
      invalidShapeOptions,
    ))).toBe(true)

    expect(Result.isFailure(tryStepUpResult(
      stationaryBody,
      stationaryBody.y,
      blockedX,
      freeZ,
      BlocksPerSecond(0),
      {
        ...invalidShapeOptions,
        // @ts-expect-error -- malformed step height exercises resolver validation.
        stepHeight: Number.NaN,
      },
    ))).toBe(true)
    expect(Result.isFailure(tryStepUpResult(
      stationaryBody,
      stationaryBody.y,
      blockedX,
      freeZ,
      // @ts-expect-error -- malformed velocity exercises resolver validation.
      Number.NaN,
      invalidShapeOptions,
    ))).toBe(true)
    expect(Result.isFailure(tryStepUpResult(
      stationaryBody,
      stationaryBody.y,
      blockedX,
      freeZ,
      BlocksPerSecond(0),
      { ...invalidShapeOptions, stepHeight: BlockLength(-0.1) },
    ))).toBe(true)

    const overflowHeightOptions = withWorld(() => false, {
      halfWidth: 0.3,
      halfHeight: 0.5,
      stepHeight: Number.MAX_VALUE,
    })
    expect(Result.isFailure(tryStepUpResult(
      stationaryBody,
      CentreY(Number.MAX_VALUE),
      blockedX,
      freeZ,
      BlocksPerSecond(0),
      overflowHeightOptions,
    ))).toBe(true)

    const overflowBoxOptions = withWorld(() => false, {
      halfWidth: Number.MAX_VALUE / 2,
      halfHeight: 0.5,
      stepHeight: 0.5,
    })
    const edgeBody = bodyAt(Number.MAX_VALUE, 1.5, 0.5)
    expect(Result.isFailure(tryStepUpResult(
      edgeBody,
      edgeBody.y,
      { blocked: true, position: edgeBody.x, velocity: edgeBody.vx },
      { blocked: false, position: edgeBody.z, velocity: edgeBody.vz },
      BlocksPerSecond(0),
      overflowBoxOptions,
    ))).toBe(true)

    const raisedXBody = bodyAt(0.5, 1.5, 0.5, 1, 0, 0)
    expect(Result.isFailure(tryStepUpResult(
      raisedXBody,
      raisedXBody.y,
      { blocked: true, position: raisedXBody.x, velocity: raisedXBody.vx },
      { blocked: false, position: raisedXBody.z, velocity: raisedXBody.vz },
      BlocksPerSecond(0),
      invalidShapeOptions,
    ))).toBe(true)

    const raisedZBody = bodyAt(0.5, 1.5, 0.5, 0, 0, 1)
    expect(Result.isFailure(tryStepUpResult(
      raisedZBody,
      raisedZBody.y,
      { blocked: false, position: raisedZBody.x, velocity: raisedZBody.vx },
      { blocked: true, position: raisedZBody.z, velocity: raisedZBody.vz },
      BlocksPerSecond(0),
      invalidShapeOptions,
    ))).toBe(true)

    const fullShape = localShape({ minX: 0, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
    const retryInvalidShape = withWorld(() => false, {
      halfWidth: 0.3,
      halfHeight: 0.5,
      stepHeight: 0.5,
      blockShapeAt: (bx, by, bz) => {
        if (by === 2) return invalidShape
        if (bx === 1 && by === 1 && bz === 0) return fullShape
        return null
      },
    })
    expect(Result.isFailure(resolveBodyResult(
      bodyAt(1, 1.4, 0.5, 0.5, 0, 0),
      DT,
      retryInvalidShape,
    ))).toBe(true)

    const noSupport = tryStepUpResult(
      stationaryBody,
      stationaryBody.y,
      blockedX,
      freeZ,
      BlocksPerSecond(0),
      withWorld(() => false, { stepHeight: 0.5 }),
    )
    expect(noSupport).toEqual(Result.succeed(null))

    const noHorizontalAttempt = tryStepUpResult(
      stationaryBody,
      stationaryBody.y,
      { blocked: false, position: stationaryBody.x, velocity: stationaryBody.vx },
      { blocked: false, position: stationaryBody.z, velocity: stationaryBody.vz },
      BlocksPerSecond(0),
      withWorld(() => false, { stepHeight: 0.5 }),
    )
    expect(noHorizontalAttempt).toEqual(Result.succeed(null))
  })

  it('propagates finite-geometry failures after step-up validation', () => {
    const blockedX = { blocked: true, position: PositionAxis(0.5), velocity: BlocksPerSecond(0) }
    const freeZ = { blocked: false, position: PositionAxis(0.5), velocity: BlocksPerSecond(0) }
    const huge = Number.MAX_VALUE

    const horizontalBoxFailure = tryStepUpResult(
      bodyAt(0.5, -huge * 0.75, 0.5),
      CentreY(-huge * 0.75),
      blockedX,
      freeZ,
      BlocksPerSecond(0),
      withWorld(() => false, {
        halfWidth: 0.5,
        halfHeight: huge * 0.4,
        stepHeight: huge * 0.5,
      }),
    )
    expect(Result.isFailure(horizontalBoxFailure)).toBe(true)

    let xReads = 0
    const changingXBody: Body = {
      ...bodyAt(0.5, 1.5, 0.5),
      get x() {
        xReads += 1
        return xReads === 1 ? PositionAxis(0.5) : PositionAxis(Number.MAX_VALUE)
      },
    }
    const raisedAfterXFailure = tryStepUpResult(
      changingXBody,
      CentreY(1.5),
      blockedX,
      freeZ,
      BlocksPerSecond(0),
      withWorld(() => false, { halfWidth: huge / 2, stepHeight: 0.5 }),
    )
    expect(Result.isFailure(raisedAfterXFailure)).toBe(true)
  })

  it('rejects an invalid block coordinate derived from a colliding custom floor', () => {
    const extendedShape = localShape({
      minX: -Number.MAX_VALUE,
      maxX: 1,
      minY: 0,
      maxY: 1,
      minZ: 0,
      maxZ: 1,
    })
    const options = withWorld(() => false, {
      halfWidth: 0.3,
      halfHeight: 1,
      blockShapeAt: (_bx, by) => by === 1 ? extendedShape : null,
    })
    const falling = { kind: 'dynamic', x: 0.5, y: 2.9, z: 0.5, vx: 0, vy: -4, vz: 0 } as const
    const result = resolveVerticalResult(options, boxOf(falling, HalfHeight(1), BlockLength(0.3)), {
      blocked: false,
      position: CentreY(2.9),
      velocity: BlocksPerSecond(-4),
    }, DT)

    expect(Result.isFailure(result)).toBe(true)
  })

  it('validates swept-motion inputs and handles each collision axis', () => {
    const empty = withWorld(() => false, { halfWidth: 0.25, halfHeight: 0.25 })
    const start = bodyAt(0.5, 0.5, 0.5)
    expect(Result.isSuccess(resolveSweptMotionResult(start, bodyAt(0.6, 0.5, 0.5), empty))).toBe(true)
    expect(Result.isFailure(resolveSweptMotionResult(
      // @ts-expect-error -- malformed coordinates exercise swept-motion validation.
      { ...start, x: Number.NaN },
      start,
      empty,
    ))).toBe(true)
    expect(Result.isFailure(resolveSweptMotionResult(start, bodyAt(2.5, 0.5, 0.5), {
      ...empty,
      // @ts-expect-error -- malformed dimensions exercise swept-motion validation.
      halfWidth: Number.NaN,
    }))).toBe(true)
    expect(Result.isFailure(resolveSweptMotionResult(
      bodyAt(Number.MAX_VALUE, 0.5, 0.5),
      start,
      { ...empty, halfWidth: BlockLength(Number.MAX_VALUE / 2) },
    ))).toBe(true)
    expect(Result.isFailure(resolveSweptMotionResult(start, bodyAt(Number.MAX_VALUE, 0.5, 0.5), {
      ...empty,
      halfWidth: BlockLength(Number.MAX_VALUE / 2),
    }))).toBe(true)

    const fullBlock = localShape({ minX: 0, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
    const wallResult = resolveSweptMotionResult(start, bodyAt(2.5, 0.5, 0.5), {
      ...empty,
      blockShapeAt: (bx, by, bz) => bx === 1 && by === 0 && bz === 0 ? fullBlock : null,
    })
    expect(unwrap(wallResult).vx).toBe(0)

    const floorResult = resolveSweptMotionResult(start, bodyAt(0.5, 2.5, 0.5), {
      ...empty,
      blockShapeAt: (bx, by, bz) => bx === 0 && by === 1 && bz === 0 ? fullBlock : null,
    })
    expect(unwrap(floorResult).vy).toBe(0)

    const zWallResult = resolveSweptMotionResult(start, bodyAt(0.5, 0.5, 2.5), {
      ...empty,
      blockShapeAt: (bx, by, bz) => bx === 0 && by === 0 && bz === 1 ? fullBlock : null,
    })
    expect(unwrap(zWallResult).vz).toBe(0)

    const invalidShape = localShape({ minX: 0.75, maxX: 0.25, minY: 0, maxY: 1, minZ: 0, maxZ: 1 })
    expect(Result.isFailure(resolveSweptMotionResult(start, bodyAt(2.5, 0.5, 0.5), {
      ...empty,
      blockShapeAt: () => invalidShape,
    }))).toBe(true)
  })

  it('propagates invalid resolver values and contact hazard sampling failures', () => {
    const options = withWorld(() => false)
    const body = bodyAt(0.5, 10, 0.5)
    const invalidOptions = { ...options, halfWidth: Number.NaN }
    expect(Result.isFailure(resolveBodyResult(
      body,
      DT,
      // @ts-expect-error -- malformed dimensions exercise resolver validation.
      invalidOptions,
    ))).toBe(true)
    expect(Result.isFailure(resolveWorldResult(
      [body],
      // @ts-expect-error -- malformed delta exercises resolver validation.
      Number.NaN,
      options,
    ))).toBe(true)
    expect(Result.isFailure(resolveBodyResult(
      body,
      // @ts-expect-error -- malformed delta exercises resolver validation.
      Number.NaN,
      options,
    ))).toBe(true)
    expect(Result.isFailure(stepBodyResult(
      body,
      // @ts-expect-error -- malformed delta exercises resolver validation.
      Number.NaN,
      options,
    ))).toBe(true)
    expect(Result.isFailure(stepWorldResult(
      [],
      // @ts-expect-error -- malformed delta exercises resolver validation.
      Number.NaN,
      options,
    ))).toBe(true)
    expect(Result.isFailure(resolveBodyResult(
      // @ts-expect-error -- malformed position exercises resolver validation.
      { ...body, x: Number.NaN },
      DT,
      options,
    ))).toBe(true)
    expect(Result.isFailure(stepBodyResult(
      // @ts-expect-error -- malformed velocity exercises resolver validation.
      { ...body, vx: Number.NaN },
      DT,
      options,
    ))).toBe(true)
    expect(Result.isFailure(maxSpeedWithoutTunnellingResult(
      // @ts-expect-error -- malformed size exercises tunnelling-guard validation.
      Number.NaN,
      BlockLength(1),
      DeltaTimeSecs(1),
    ))).toBe(true)

    const cactus = sampleOf('cactus')
    const hazardousSample = {
      ...cactus,
      properties: {
        ...cactus.properties,
        contactDamage: Number.NaN,
      },
    }
    const hazardousOptions = withWorld(() => false, {
      environment: {
        // @ts-expect-error -- malformed hazard data exercises environment validation.
        blockAt: () => Result.succeed(hazardousSample),
      },
    })
    const staticBody: Body = { ...bodyAt(0.5, 0.5, 0.5), kind: 'static' }
    expect(Result.isFailure(resolveBodyResult(staticBody, DT, hazardousOptions))).toBe(true)
  })

  it('propagates failed AABB reconstruction after vertical and horizontal resolution', () => {
    const options = withWorld(() => false, { halfWidth: 0.5, halfHeight: 0.5 })
    const changingBody = (values: ReadonlyArray<number>, vx = 0, vz = 0) => {
      let reads = 0
      const body: Body = {
        ...bodyAt(0.5, 1.5, 0.5, vx, 0, vz),
        // @ts-expect-error -- malformed coordinates exercise reconstruction validation.
        get x() {
          const value = values.at(Math.min(reads, values.length - 1))
          reads += 1
          if (value === undefined) throw new Error('Expected a scripted coordinate sample')
          if (Number.isNaN(value)) {
            return Number.NaN
          }
          return PositionAxis(value)
        },
      }
      return { body, reads: () => reads }
    }

    const verticalBox = changingBody([0.5, 0.5, Number.NaN])
    expect(Result.isFailure(resolveBodyResult(verticalBox.body, DT, options))).toBe(true)
    expect(verticalBox.reads()).toBe(3)

    const boxAfterY = changingBody([0.5, Number.NaN], 1)
    expect(Result.isFailure(resolveBodyResult(boxAfterY.body, DT, options))).toBe(true)
    expect(boxAfterY.reads()).toBe(2)

    const boxAfterX = changingBody([0.5, 0.5, Number.MAX_VALUE], 0, 1)
    expect(Result.isFailure(resolveBodyResult(boxAfterX.body, DT, withWorld(() => false, {
      halfWidth: Number.MAX_VALUE / 2,
      halfHeight: 0.5,
    })))).toBe(true)
    expect(boxAfterX.reads()).toBe(3)
  })
})
