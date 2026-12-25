---
"@nerima-games/mc-physics": patch
---

Stop fast bodies from ending a step inside a block. `stepBody` let a body into a wall when one step moved it sideways by its own width or more and the step ended inside that wall. A fast fall that also hit a wall could end inside the floor. A body that moves sideways by its own width or more in one step now stops in front of a ledge instead of stepping up.
