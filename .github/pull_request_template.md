## What changes, in one sentence

<!-- Plain English, for someone who has not read the code. -->

## Lane

<!-- Tick one. The reviewer checks it. If unsure, pick the higher lane. -->
- [ ] **Green**: wording, notes, docs or tidy-up only. Nothing anyone sees on screen or any behaviour changes.
- [ ] **Amber**: changes a screen, changes behaviour, or comes from someone else.
- [ ] **Red**: touches a live service, a deploy, money, settings or deletes something.

## Before and after

<!-- Fill in the parts that apply; delete the rest. No pack, no merge. -->

### Screens (anything on screen)

| Before | After |
|---|---|
| ![before](link) | ![after](link) |

Try it: <!-- link to a working preview, or the steps to see it -->

### Flow (anything that behaves differently)

```mermaid
flowchart LR
  %% before
```

```mermaid
flowchart LR
  %% after: mark the changed step with :::changed
  classDef changed fill:#ffe9a8,stroke:#b8860b
```

### Architecture (anything that changes how parts fit together)

```mermaid
flowchart TB
  %% before
```

```mermaid
flowchart TB
  %% after
```

### Wording or tidy-up only

- What is different:
- What could go wrong:

## Checks

- [ ] Tests run, and the result:
- [ ] Reviewed by an agent that did not build this, and the result:
