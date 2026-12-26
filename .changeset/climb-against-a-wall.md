---
'@nerima-games/mc-physics': minor
---

Climb a ladder only while jumping or pressed against a wall, as Java does. Walking forward used to climb from anywhere on a ladder, so a sneaking player rose off the block and fell past its edge.

`stepBody` and `stepWorld` now return `StepResolution`, a `Resolution` with `horizontalCollision`. Pass it to `applyMovementFriction` as `MovementContext.horizontalCollision` after each step. A caller that does not pass it climbs only by jumping.
