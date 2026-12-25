---
"@nerima-games/mc-physics": patch
---

Keep a fast body moving along a wall it touches. `stepBody` treated each seam between the wall's blocks as a floor or another wall, so a fall faster than about 12 blocks per second lost its speed at every seam. A 60-block fall against a wall took 197 steps instead of 68.
