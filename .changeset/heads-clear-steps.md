---
"@nerima-games/mc-physics": patch
---

Stop step-up from lifting a body into a ceiling. `stepBody` checked the space over the step but not the ceiling the body was still under, so walking out from under a low ceiling onto a step left the head inside the ceiling block. The body now stays in front of the step when it would overlap any block on top of it.
