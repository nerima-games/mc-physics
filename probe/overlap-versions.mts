// Replays the CI counterexample, then runs random worlds shaped like the property, per version. argv: seconds roots...
const roots = process.argv.slice(3), secs = Number(process.argv[2])
const { Result }: any = await import(`${roots[0]}/node_modules/effect/dist/index.js`)
const k: any = await import(`${roots[0]}/node_modules/@nerima-games/mc-kernel/dist/index.js`)
const props = Result.getOrThrow(k.resolveBlockProperties({ collisionShape: 'full' }))
const E = 1e-9
const world = (hs: number[], ceil: number) => { const n = hs.length; const h = (x: number, z: number) => hs[(((x * 7 + z * 13) % n) + n) % n]!; return (x: number, y: number, z: number) => y <= h(x, z) || y >= ceil - h(x, z) % 2 }
const hit = (solid: any, b: any) => { const o = []; for (let x = Math.floor(b.x - .3); x <= Math.floor(b.x + .3); x++) for (let y = Math.floor(b.y - .9); y <= Math.floor(b.y + .9); y++) for (let z = Math.floor(b.z - .3); z <= Math.floor(b.z + .3); z++) { const d = [Math.min(b.x + .3, x + 1) - Math.max(b.x - .3, x), Math.min(b.y + .9, y + 1) - Math.max(b.y - .9, y), Math.min(b.z + .3, z + 1) - Math.max(b.z - .3, z)]; if (solid(x, y, z) && d.every((v) => v > E)) o.push({ cell: [x, y, z], overlap: d }) } return o }
const out = (v: number, a: number, b: number) => v < Math.min(a, b) - 1e-6 || v > Math.max(a, b) + 1e-6
const run = (stepBody: any, solid: any, vx: number, vz: number, dt: number) => {
  const o: any = { halfWidth: .3, halfHeight: .9, environment: { blockAt: () => Result.succeed(null) }, blockPropertiesAt: (x: any, y: any, z: any) => Result.succeed(solid(x, y, z) ? props : null) }
  let c: any = Result.getOrThrow(stepBody({ kind: 'dynamic', x: .5, y: 7, z: .5, vx: 0, vy: 0, vz: 0 }, dt, o))
  for (let f = 0; f < 60; f++) {
    const from = { ...c.body, vx, vz, vy: c.isGrounded ? 8.4 : c.body.vy }
    c = Result.getOrThrow(stepBody(from, dt, o)); const hits = hit(solid, c.body)
    if (hits.length) return { frame: f, from: [from.x, from.y, from.z], vyIn: from.vy, move: [vx * dt, null, vz * dt], to: [c.body.x, c.body.y, c.body.z], vOut: [c.body.vx, c.body.vy, c.body.vz], xPushedBack: out(c.body.x, from.x, from.x + vx * dt), zPushedBack: out(c.body.z, from.z, from.z + vz * dt), hits }
  }
  return null
}
const rng = (s: number) => () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
for (const v of roots) {
  const { stepBody }: any = await import(`${v}/src/domain/resolve.ts`), name = v.split('/').pop()
  console.log(name, 'CI counterexample:', JSON.stringify(run(stepBody, world([0, 4, 1], 9), 5.999999990000009, -4.941176471764711, 0.04999999999999993)))
  const one = (label: string, solid: any, body: any, dt: number, hw: number) => {
    const o: any = { halfWidth: hw, halfHeight: .9, environment: { blockAt: () => Result.succeed(null) }, blockPropertiesAt: (x: any, y: any, z: any) => Result.succeed(solid(x, y, z) ? props : null) }
    const b = Result.getOrThrow(stepBody({ kind: 'dynamic', ...body }, dt, o)).body
    let deep = 0
    for (let x = Math.floor(b.x - hw); x <= Math.floor(b.x + hw); x++) for (let y = Math.floor(b.y - .9); y <= Math.floor(b.y + .9); y++) for (let z = Math.floor(b.z - hw); z <= Math.floor(b.z + hw); z++) if (solid(x, y, z)) deep = Math.max(deep, Math.min(Math.min(b.x + hw, x + 1) - Math.max(b.x - hw, x), Math.min(b.y + .9, y + 1) - Math.max(b.y - .9, y), Math.min(b.z + hw, z + 1) - Math.max(b.z - hw, z)))
    console.log(name, label, deep > E ? 'INSIDE' : 'clear', JSON.stringify({ deep, x: b.x, feet: b.y - .9, z: b.z }))
  }
  const last = { x: 3.9999999995000004, y: 3.2438500000000103, z: -3.4529411774117644, vx: 5.999999990000009, vy: -8.34699999999999, vz: -4.941176471764711 }
  one('A last step of the CI case', world([0, 4, 1], 9), last, 0.04999999999999993, .3)
  one('B same step, player, next column is a tall wall', (x: number, y: number, z: number) => y <= (x === 3 && z === -4 ? 1 : x === 4 && z === -5 ? 5 : 0), last, 0.04999999999999993, .3)
  one('C 1.4-wide body on a ledge, 9 blocks/s into a wall across a one-block pit', (x: number, y: number) => x >= 2 || (x <= 0 && y <= 0), { x: 1.3, y: 1.9, z: .5, vx: 9, vy: 0, vz: 0 }, .05, .7)
  const r = rng(20261226), end = Date.now() + secs * 1000; let n = 0, bad = 0, xb = 0, zb = 0, neither = 0; const ex: any[] = []
  while (Date.now() < end) {
    const len = 3 + Math.floor(r() * 6), hs = Array.from({ length: len }, () => Math.floor(r() * 6)), ceil = 9 + Math.floor(r() * 3), vx = r() * 12 - 6, vz = r() * 12 - 6, dt = .001 + r() * .049; n++
    const f = run(stepBody, world(hs, ceil), vx, vz, dt)
    if (f) { bad++; if (f.xPushedBack) xb++; else if (f.zPushedBack) zb++; else neither++; if (ex.length < 2 || (!f.xPushedBack && neither <= 2)) ex.push({ hs, ceil, vx, vz, dt, ...f }) }
  }
  console.log(name, JSON.stringify({ worlds: n, bad, xb, zb, neither })); for (const e of ex) console.log('  ', JSON.stringify(e))
}
