/** A walking body on ladders: input, step and friction run in the order a game tick runs them. */
import { describe, expect, it } from 'vitest'
import { Option, Result } from 'effect'
import { AngleRadians, BlockId, PositionAxis, blockIdOf, encodeBlockState, type BlockAxis, type BlockType } from '@nerima-games/mc-kernel'
import { CentreY, PLAYER_HALF_HEIGHT, PLAYER_HALF_WIDTH } from '../src/domain/coordinates'
import { DeltaTimeSecs } from '../src/domain/delta-time'
import type { Body } from '../src/domain/integrate'
import { resolveOptionsFromKernel } from '../src/domain/kernel-world'
import { applyMovementFriction, applyMovementInput, type MovementContext, type MovementInput } from '../src/domain/movement'
import { BlockLength, BlocksPerSecond } from '../src/domain/physical-units'
import { resolveBody, resolveWorld, stepBody, stepWorld, type Resolution, type ResolveOptions } from '../src/domain/resolve'

type Facing = 'north' | 'south' | 'east' | 'west'
type Cells = (x: number, y: number, z: number) => 'stone' | 'ladder' | null

const TICK = DeltaTimeSecs(0.05)
const HALF_WIDTH = Number(PLAYER_HALF_WIDTH)
const HALF_HEIGHT = Number(PLAYER_HALF_HEIGHT)
const FACINGS: ReadonlyArray<Facing> = ['north', 'south', 'east', 'west']

const unwrap = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw new Error(String(result.failure))
  return result.success
}
const idOf = (block: BlockType): BlockId => Option.getOrThrow(blockIdOf(block))
const LADDER = idOf('ladder')
const STONE = idOf('stone')
const footOf = (body: Body): number => Number(body.y) - HALF_HEIGHT

const optionsFor = (cells: Cells, facing: Facing): ResolveOptions => {
  const state = unwrap(encodeBlockState(LADDER, { facing }))
  return resolveOptionsFromKernel({
    blockIdAt: (x: BlockAxis, y: BlockAxis, z: BlockAxis) => {
      const cell = cells(x, y, z)
      if (cell === null) return null
      return cell === 'ladder' ? LADDER : STONE
    },
    blockStateAt: (x: BlockAxis, y: BlockAxis, z: BlockAxis) => (cells(x, y, z) === 'ladder' ? state : undefined),
    halfWidth: PLAYER_HALF_WIDTH,
    halfHeight: PLAYER_HALF_HEIGHT,
  })
}

const standingAt = (x: number, foot: number, z: number): Body => ({
  kind: 'dynamic',
  x: PositionAxis(x),
  y: CentreY(foot + HALF_HEIGHT),
  z: PositionAxis(z),
  vx: BlocksPerSecond(0),
  vy: BlocksPerSecond(0),
  vz: BlocksPerSecond(0),
})

/** Yaw 0 walks towards -Z. */
const keys = (overrides: Partial<MovementInput>): MovementInput => ({
  forward: 0,
  strafe: 0,
  yawRadians: AngleRadians(0),
  sprint: false,
  sneak: false,
  jumpPressed: false,
  ...overrides,
})

const walk = (cells: Cells, facing: Facing, start: Body, input: MovementInput, ticks: number): ReadonlyArray<Body> => {
  const options = { ...optionsFor(cells, facing), sneaking: input.sneak }
  const contextOf = (body: Body, isGrounded: boolean, horizontalCollision: boolean): MovementContext => {
    const foot = footOf(body)
    const touched = [foot, Number(body.y), foot + 2 * HALF_HEIGHT].flatMap((y) =>
      [Number(body.z) - HALF_WIDTH, Number(body.z) + HALF_WIDTH].map((z) =>
        cells(Math.floor(Number(body.x)), Math.floor(y), Math.floor(z))))
    return {
      isGrounded,
      inFluid: false,
      climbable: touched.includes('ladder'),
      horizontalCollision,
      surfaceBlockId: null,
      movementBlockIds: [],
    }
  }
  const path: Array<Body> = []
  let body = start
  let isGrounded = true
  for (let tick = 0; tick < ticks; tick += 1) {
    const pushed: Body = unwrap(applyMovementInput(body, input, contextOf(body, isGrounded, false)))
    const moved: Resolution = unwrap(stepBody(pushed, TICK, options))
    isGrounded = moved.isGrounded
    body = unwrap(applyMovementFriction(moved.body, input, contextOf(moved.body, isGrounded, moved.horizontalCollision)))
    path.push(body)
  }
  return path
}

const lowestFoot = (path: ReadonlyArray<Body>): number => Math.min(...path.map(footOf))
const highestFoot = (path: ReadonlyArray<Body>): number => Math.max(...path.map(footOf))
const last = (path: ReadonlyArray<Body>): Body => {
  const body = path.at(-1)
  if (body === undefined) throw new Error('the walk has no ticks')
  return body
}

describe('a ladder in the open, on a single block', () => {
  const cells: Cells = (x, y, z) => {
    if (x !== 8 || z !== 8) return null
    if (y === 0) return 'stone'
    return y === 1 ? 'ladder' : null
  }

  it.each(FACINGS)('does not let a sneaking player walk off the edge (facing %s)', (facing) => {
    const path = walk(cells, facing, standingAt(8.5, 1, 8.5), keys({ forward: 1, sneak: true }), 120)

    expect(lowestFoot(path)).toBeGreaterThanOrEqual(1)
    expect(Number(last(path).z)).toBeCloseTo(8 - HALF_WIDTH, 1)
  })

  it.each(['north', 'east', 'west'] as const)('does not lift a player who walks past it (facing %s)', (facing) => {
    const path = walk(cells, facing, standingAt(8.5, 1, 8.5), keys({ forward: 1 }), 10)

    expect(highestFoot(path)).toBe(1)
  })
})

describe('five rungs on a wall', () => {
  const cells: Cells = (_x, y, z) => {
    if (y <= 0) return 'stone'
    if (y > 5) return null
    if (z >= 0 && z <= 3) return 'stone'
    return z === 4 ? 'ladder' : null
  }
  const foot = standingAt(2.5, 1, 4.6)

  it.each([
    { name: 'forward', input: keys({ forward: 1 }) },
    { name: 'sideways', input: keys({ strafe: 1, yawRadians: AngleRadians(Math.PI / 2) }) },
    { name: 'forward while sneaking', input: keys({ forward: 1, sneak: true }) },
  ])('climbs onto the wall while pressed into it: $name', ({ input }) => {
    const path = walk(cells, 'south', foot, input, 200)
    const onTop = path.find((body) => footOf(body) >= 6 && Number(body.z) < 4 - HALF_WIDTH)

    expect(onTop).toBeDefined()
  })

  it('climbs while jump is held, without touching the wall', () => {
    expect(highestFoot(walk(cells, 'south', foot, keys({ jumpPressed: true }), 60))).toBeGreaterThan(4)
  })

  it('does not climb without a key', () => {
    expect(highestFoot(walk(cells, 'south', foot, keys({}), 20))).toBe(1)
  })
})

describe('horizontalCollision', () => {
  const wall: Cells = (x, y, z) => (y <= 0 || (x === 2 && y <= 2) || (z === 2 && y <= 2) ? 'stone' : null)
  const options = optionsFor(wall, 'north')
  const moving = (x: number, z: number, vx: number, vz: number): Body => ({
    ...standingAt(x, 1, z),
    vx: BlocksPerSecond(vx),
    vz: BlocksPerSecond(vz),
  })

  it.each([
    { name: 'a wall on X', body: moving(1.6, 0.5, 4, 0), expected: true },
    { name: 'a wall on Z', body: moving(0.5, 1.6, 0, 4), expected: true },
    { name: 'a wall on one of two axes', body: moving(1.6, 0.5, 4, 1), expected: true },
    { name: 'open floor', body: moving(0.5, 0.5, 4, 4), expected: false },
    { name: 'leaning on a wall without moving', body: moving(1.7, 0.5, 0, 0), expected: false },
  ])('reports $name as $expected', ({ body, expected }) => {
    expect(unwrap(stepBody(body, TICK, options)).horizontalCollision).toBe(expected)
    expect(unwrap(stepWorld([body], TICK, options)).map((result) => result.horizontalCollision)).toEqual([expected])
  })

  it('is reported when only contacts are settled', () => {
    const inside = moving(1.75, 0.5, 4, 0)

    expect(unwrap(resolveBody(inside, TICK, options)).horizontalCollision).toBe(true)
    expect(unwrap(resolveWorld([inside], TICK, options)).map((result) => result.horizontalCollision)).toEqual([true])
  })

  it('does not count the edge that holds a sneaking player', () => {
    const block: Cells = (x, y, z) => (x === 0 && y === 0 && z === 0 ? 'stone' : null)
    const held = unwrap(stepBody(moving(1.28, 0.5, 4, 0), TICK, { ...optionsFor(block, 'north'), sneaking: true }))

    expect(held.body.vx).toBe(0)
    expect(held.horizontalCollision).toBe(false)
  })

  it('does not count a ledge that was stepped onto', () => {
    const ledge: Cells = (x, y) => (y <= 0 || (x >= 2 && y === 1) ? 'stone' : null)
    const stepped = unwrap(stepBody(moving(1.6, 0.5, 4, 0), TICK, { ...optionsFor(ledge, 'north'), stepHeight: BlockLength(1) }))

    expect(footOf(stepped.body)).toBeCloseTo(2, 9)
    expect(stepped.horizontalCollision).toBe(false)
  })
})
