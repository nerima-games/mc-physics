---
'@nerima-games/mc-physics': patch
---

Keep a sneaking player from walking off an edge right after a small step down. `stepBody` held them back only while they stood on something, so in the ticks it took to drop from a pressure plate to the block under it they walked past the edge of that block and fell. They are now also held when a fall has just begun and the ground is within 0.6 blocks. Jumping over an edge while sneaking still works.
