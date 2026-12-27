# Messaging

Only what [`layers.md`](../../registry/docs/agents/layers.md) does not define.

**Firing**:
One call the clock owes a scheduled task, for one Slot. It is no message.
_Avoid_: Tick, clock event

**Slot**:
The moment a Firing is due, whenever it is actually called.
_Avoid_: Run time, fired at
