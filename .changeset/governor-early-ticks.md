---
"goatly": patch
---

Stop the next query worker on the next tick when memory is still short, also when the timer fires a few milliseconds early. Before, the stop could wait one more tick on Node.
