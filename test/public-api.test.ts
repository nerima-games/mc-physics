/**
 * The barrel is what mc-sim imports. A re-export dropped here is invisible to
 * every other test in this repository and breaks the simulation, so it is
 * pinned explicitly.
 *
 * It also pins the constants that plan.md §3.4 records as measured facts about
 * the reference implementation, so that changing one is a deliberate act.
 */
import { describe, expect, it } from 'vitest'
import { Option, Result } from 'effect'
import { blockIdOf, encodeBlockState } from '@nerima-games/mc-kernel'
import * as physics from '../src/index'

describe('public API surface', () => {
  it('re-exports every public runtime value', () => {
      const expected = [
        // coordinates
        'FootY',
        'CentreY',
        'HalfHeight',
        'centreOfFoot',
        'footOfCentre',
        'standingPlaneAbove',
        'PLAYER_HALF_WIDTH',
        'PLAYER_HALF_HEIGHT',
        'position',
        'entityAABB',
        'blockAABB',
        'aabbsOfBlockShape',
        'aabbOfCollisionShape',
        'intersects',
        'penetrationY',
        'collidesWith',
        'isRestingOn',
        'CONTACT_EPSILON',
        // shape-data
        'FULL_BLOCK_SHAPE',
        'SLAB_SHAPE',
        'CACTUS_SHAPE',
        'PRESSURE_PLATE_SHAPE',
        'COLLISION_SHAPE_AABBS',
        // delta-time
        'DeltaTimeSecs',
        'MIN_DELTA_SECS',
        'MAX_DELTA_SECS',
        'FIRST_FRAME_DELTA_SECS',
        'MonotonicTimeSecs',
        'clampFrameDelta',
        'deltaTimeBetween',
        'isClampedDelta',
        // integrate
        'GRAVITY_Y',
        'TERMINAL_VELOCITY_Y',
        'integrate',
        'integrateBody',
        'maxFallPerStep',
        // resolve
        'resolveBody',
        'resolveWorld',
        'stepBody',
        'stepWorld',
        'maxSpeedWithoutTunnelling',
        'clampSneakEdge',
        'blockShapesAt',
        'SNEAK_EDGE_STEP_HEIGHT',
        // dda
        'voxelRaycast',
        // projectile (profile-generalized; arrow behaviour lives in ARROW_PROFILE)
        'ARROW_PROFILE',
        'SNOWBALL_PROFILE',
        'EGG_PROFILE',
        'TRIDENT_PROFILE',
        'launchProjectile',
        'stepProjectile',
        // glide (calibration constants stay module-internal; the config object is the API)
        'DEFAULT_GLIDE_CONFIG',
        'glideStep',
        // piston
        'pistonExtrusion',
        // movement
        'DEFAULT_MOVEMENT_CONFIG',
        'MovementFactor',
        'applyMovementInput',
        'applyMovementFriction',
        'applyKnockback',
        'movementCoefficientsForBlockId',
        'blockShapeForCustomState',
        // creative flight
        'createCreativeFlightState',
        'toggleCreativeFlight',
        'applyCreativeFlightInput',
        // kernel-world
        'blockAtFromKernel',
        'blockPropertiesAtFromKernel',
        'blockEnvironmentFromKernel',
        'resolveOptionsFromKernel',
        'fallingBlockCandidateAt',
        // landing
        'createFallTrackingState',
        'resetFallTrackingState',
        'advanceFallTracking',
        // environment
        'sampleSurfaceEffects',
        'applySurfaceMotion',
        'sampleBlockHazards',
        // fluid
        'sampleFluidEffects',
        'applyFluidMotion',
        // shared explosion data only; mc-sim owns execution
        'DEFAULT_EXPLOSION_LIMITS',
        // entity interaction (broad-phase, narrow-phase, mass, resolution)
        'detectEntityCollisions',
        'resolveEntityCollisions',
        'collisionOf',
        'inverseMassOf',
        'normalizedOptions',
        'potentialPairs',
        'DEFAULT_ENTITY_COLLISION_OPTIONS',
        'MAX_ITERATIONS',
        'MIN_CELL_SIZE',
        // physics-specific semantic units
        'BlockLength',
        'BlocksPerSecond',
        'BlocksPerSecondSquared',
        'PerSecond',
        'Mass',
        'InverseMass',
        'blockVectorResult',
        'velocityVectorResult',
      ]
      expect(Object.keys(physics).sort()).toEqual([...expected].sort())
  })
})

describe('public cell collision shapes', () => {
  it('returns world-space boxes from the authoritative callback', () => {
    const result = physics.blockShapesAt({
      blockPropertiesAt: () => Result.succeed(null),
      blockShapeAt: () => physics.FULL_BLOCK_SHAPE,
    }, 2, -3, 4)
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) {
      expect(result.success).toEqual([{ minX: 2, minY: -3, minZ: 4, maxX: 3, maxY: -2, maxZ: 5 }])
    }
  })

  it('returns a failure for non-integer cell coordinates', () => {
    const result = physics.blockShapesAt({ blockPropertiesAt: () => Result.succeed(null) }, 0.5, 0, 0)
    expect(Result.isFailure(result)).toBe(true)
  })

  it('rejects a state lookup without an ID before calling an override', () => {
    let called = false
    const result = physics.blockShapesAt({
      blockPropertiesAt: () => Result.succeed(null),
      blockStateAt: () => undefined,
      blockShapeAt: () => {
        called = true
        return null
      },
    }, 0, 0, 0)
    expect(Result.isFailure(result)).toBe(true)
    expect(called).toBe(false)
  })

  it('selects kernel geometry before custom state and lets an override replace it', () => {
    const id = Option.getOrThrow(blockIdOf('brewing_stand'))
    const state = Result.getOrThrow(encodeBlockState(id, {}))
    const options: physics.BlockShapeOptions = {
      blockIdAt: () => id,
      blockStateAt: () => state,
      customBlockShapeStateAt: () => ({ kind: 'carpet' }),
      blockPropertiesAt: () => Result.succeed(null),
    }
    const shapes = Result.getOrThrow(physics.blockShapesAt(options, 0, 0, 0))
    expect(shapes).toHaveLength(2)
    expect(Result.getOrThrow(physics.blockShapesAt({ ...options, blockShapeAt: () => null }, 0, 0, 0))).toEqual([])
    expect(Result.getOrThrow(physics.blockShapesAt({
      blockPropertiesAt: options.blockPropertiesAt,
      customBlockShapeStateAt: () => ({ kind: 'carpet' }),
    }, 0, 0, 0))).toHaveLength(1)
  })
})

describe('the measured constants plan.md §3.4 carries over', () => {
  it('pins the delta clamp bounds and the first-frame delta', () => {
      expect(physics.MIN_DELTA_SECS).toBe(0.001)
      expect(physics.MAX_DELTA_SECS).toBe(0.05)
      expect(physics.FIRST_FRAME_DELTA_SECS).toBe(0.016)
  })

  // REGRESSION: the clamp bounds above are the INTEGRATOR's safe range, and the
  // `DeltaTimeSecs` brand deliberately does not enforce them — it mirrors
  // kernel's (mc-kernel/domain/quantities.ts:37-42) "finite, non-negative"
  // refinement exactly, because the two share the brand key `'DeltaTimeSecs'`
  // and are therefore one type to TypeScript. Pinned in the barrel as well as
  // in domain/delta-time.ts, because a consumer meets it through the barrel.
  // See domain/delta-time.ts for why the clamp belongs at the boundary instead.
  it('pins DeltaTimeSecs to kernel’s refinement, with the clamp applied at the boundary', () => {
      expect(physics.DeltaTimeSecs(0)).toBe(0)
      expect(physics.DeltaTimeSecs(30)).toBe(30)
      expect(Result.isFailure(physics.DeltaTimeSecs.result(-1))).toBe(true)
      expect(Option.isNone(physics.DeltaTimeSecs.option(Number.NaN))).toBe(true)

      expect(physics.isClampedDelta(physics.clampFrameDelta(physics.DeltaTimeSecs(30)))).toBe(true)
      expect(physics.isClampedDelta(physics.DeltaTimeSecs(30))).toBe(false)
  })

  it('pins gravity, terminal velocity and the player half-extents', () => {
      expect(physics.GRAVITY_Y).toBe(-9.82)
      expect(physics.TERMINAL_VELOCITY_Y).toBe(-32)
      expect(physics.PLAYER_HALF_WIDTH).toBe(0.3)
      expect(Number(physics.PLAYER_HALF_HEIGHT)).toBe(0.9)
  })

  it('keeps terminal velocity strictly inside what the delta cap allows the resolver to catch', () => {
      // 1.8 / 0.05 = 36 is the largest safe magnitude; -32 leaves headroom.
      // Asserting the derivation, not just the number, so that changing either
      // constant without the other fails here.
      const bodyHeight = 2 * Number(physics.PLAYER_HALF_HEIGHT)
      expect(Math.abs(physics.TERMINAL_VELOCITY_Y)).toBeLessThan(bodyHeight / physics.MAX_DELTA_SECS)
      const maxFall = physics.maxFallPerStep(physics.DeltaTimeSecs(physics.MAX_DELTA_SECS))
      expect(Result.isSuccess(maxFall)).toBe(true)
      if (Result.isSuccess(maxFall)) {
        expect(Number(maxFall.success)).toBeLessThanOrEqual(bodyHeight)
      }
  })

  it('the contact epsilon is far above the float error and far below anything perceivable', () => {
      expect(physics.CONTACT_EPSILON).toBeGreaterThan(Number.EPSILON * 1000)
      expect(physics.CONTACT_EPSILON).toBeLessThan(1e-6)
  })
})
