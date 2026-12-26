---
capability: monorepo_refactor
version: 1
---
# Monorepo refactoring

1. List every usage before you change a shared symbol.
2. Move in steps that each keep the build green.
3. Behaviour must stay the same unless the task says otherwise.
4. In the summary, list affected packages and anything you deliberately left alone.
