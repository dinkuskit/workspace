---------------------------- MODULE Recovery ----------------------------
EXTENDS Naturals, Sequences, FiniteSets

Editors == {"one", "two"}
Keys == {"k1", "k2", "k3"}
MaxGen == 3
MaxLen == 4

NoReq == [active |-> FALSE, key |-> "none", gen |-> 0, ver |-> 0, base |-> 0]

VARIABLES linked, editors, gen, version, history, receipts, client
vars == <<linked, editors, gen, version, history, receipts, client>>

Init ==
  /\ linked = TRUE
  /\ editors = Editors
  /\ gen = 1
  /\ version = 0
  /\ history = <<>>
  /\ receipts = [k \in Keys |-> 0]
  /\ client = [e \in Editors |-> [gen |-> 1, ver |-> 0, base |-> 0, req |-> NoReq]]

\* Authorized editor refreshes its lease to the active generation, version and head.
Reopen(e) ==
  /\ e \in editors
  /\ client[e].req.active = FALSE
  /\ client' = [client EXCEPT ![e] =
       [gen |-> gen, ver |-> version, base |-> Len(history), req |-> NoReq]]
  /\ UNCHANGED <<linked, editors, gen, version, history, receipts>>

\* Editor prepares a write from its cached lease (which may become stale after a rewind).
PrepareWrite(e, k) ==
  /\ e \in editors
  /\ linked
  /\ client[e].req.active = FALSE
  /\ receipts[k] = 0
  /\ \A other \in Editors : client[other].req.key # k
  /\ client' = [client EXCEPT ![e].req =
       [active |-> TRUE, key |-> k,
        gen |-> client[e].gen, ver |-> client[e].ver, base |-> client[e].base]]
  /\ UNCHANGED <<linked, editors, gen, version, history, receipts>>

\* Write guard checks BOTH (writerGeneration, version, head) AND current authorization.
\* Models both normal reply delivery and lost acknowledgement after confirmation.
CommitWrite(e, lostAck) ==
  /\ client[e].req.active = TRUE
  /\ LET r == client[e].req IN
      /\ e \in editors
      /\ linked
      /\ r.gen = gen
      /\ r.ver = version
      /\ r.base = Len(history)
      /\ receipts[r.key] = 0
      /\ Len(history) < MaxLen
      /\ LET nextVer == version + 1
             nextIdx == Len(history) + 1
             entry == [ver |-> nextVer, gen |-> gen,
                       parent |-> r.base, key |-> r.key,
                       rollback |-> FALSE, authorized |-> TRUE]
         IN
           /\ history' = Append(history, entry)
           /\ version' = nextVer
           /\ receipts' = [receipts EXCEPT ![r.key] = nextIdx]
           /\ IF lostAck
              THEN UNCHANGED client
              ELSE client' = [client EXCEPT ![e] =
                     [gen |-> gen, ver |-> nextVer, base |-> nextIdx, req |-> NoReq]]
  /\ UNCHANGED <<linked, editors, gen>>

\* Retrying a write whose acknowledgement was lost recovers the original
\* confirmed receipt without creating a duplicate checkpoint.
RetryLostAck(e) ==
  /\ client[e].req.active = TRUE
  /\ LET r == client[e].req IN
      /\ e \in editors
      /\ linked
      /\ receipts[r.key] > 0
      /\ LET idx == receipts[r.key] IN
           /\ history[idx].gen = r.gen
           /\ client' = [client EXCEPT ![e] =
                [gen |-> gen, ver |-> history[idx].ver, base |-> idx, req |-> NoReq]]
  /\ UNCHANGED <<linked, editors, gen, version, history, receipts>>

\* A stale-generation client (including one whose cached version matches a
\* rewound version counter!) is rejected and leaves history/state untouched.
RejectStaleWrite(e) ==
  /\ client[e].req.active = TRUE
  /\ client[e].req.gen < gen
  /\ receipts[client[e].req.key] = 0
  /\ client' = [client EXCEPT ![e].req = NoReq]
  /\ UNCHANGED <<linked, editors, gen, version, history, receipts>>

\* Drop/cancel an unconfirmed pending request (e.g. conflict or disconnect).
AbortPending(e) ==
  /\ client[e].req.active = TRUE
  /\ receipts[client[e].req.key] = 0
  /\ client' = [client EXCEPT ![e].req = NoReq]
  /\ UNCHANGED <<linked, editors, gen, version, history, receipts>>

\* Deliberate rollback to an earlier confirmed checkpoint:
\* appends a new linear revision, restores the earlier version counter (rewind!),
\* and strictly bumps writerGeneration to retire all prior writers.
Rollback(e, target) ==
  /\ e \in editors
  /\ linked
  /\ target \in 1..Len(history)
  /\ target < Len(history)
  /\ gen < MaxGen
  /\ Len(history) < MaxLen
  /\ LET nextGen == gen + 1
         restoredVer == history[target].ver
         nextIdx == Len(history) + 1
         entry == [ver |-> restoredVer, gen |-> nextGen,
                   parent |-> Len(history), key |-> "rollback",
                   rollback |-> TRUE, authorized |-> TRUE]
     IN
       /\ gen' = nextGen
       /\ version' = restoredVer
       /\ history' = Append(history, entry)
       /\ client' = [client EXCEPT ![e] =
            [gen |-> nextGen, ver |-> restoredVer, base |-> nextIdx, req |-> NoReq]]
  /\ UNCHANGED <<linked, editors, receipts>>

\* Cold/snapshot recovery bump: verifies latest confirmed state and assigns a
\* strictly monotonic new writer generation, retiring all prior generations.
RecoverResume(e) ==
  /\ e \in editors
  /\ linked
  /\ Len(history) > 0
  /\ gen < MaxGen
  /\ LET nextGen == gen + 1 IN
       /\ gen' = nextGen
       /\ client' = [client EXCEPT ![e] =
            [gen |-> nextGen, ver |-> version, base |-> Len(history), req |-> NoReq]]
  /\ UNCHANGED <<linked, editors, version, history, receipts>>

RevokeEditor(e) ==
  /\ e \in editors
  /\ editors' = editors \ {e}
  /\ UNCHANGED <<linked, gen, version, history, receipts, client>>

Unlink ==
  /\ linked
  /\ linked' = FALSE
  /\ UNCHANGED <<editors, gen, version, history, receipts, client>>

Next ==
  \/ \E e \in Editors :
       \/ Reopen(e)
       \/ \E k \in Keys : PrepareWrite(e, k)
       \/ CommitWrite(e, FALSE)
       \/ CommitWrite(e, TRUE)
       \/ RetryLostAck(e)
       \/ RejectStaleWrite(e)
       \/ AbortPending(e)
       \/ \E target \in 1..MaxLen : Rollback(e, target)
       \/ RecoverResume(e)
       \/ RevokeEditor(e)
  \/ Unlink
  \/ UNCHANGED vars

LinearAudit ==
  \A i \in 1..Len(history) :
    /\ history[i].authorized
    /\ history[i].parent = i - 1

MonotonicGeneration ==
  /\ gen >= 1
  /\ \A i \in 1..Len(history) : 1 <= history[i].gen /\ history[i].gen <= gen
  /\ \A i \in 1..Len(history), j \in 1..Len(history) :
       i < j => history[i].gen <= history[j].gen

RewindRetiresPriorGeneration ==
  \A i \in 1..Len(history) :
    history[i].rollback =>
      /\ i > 1
      /\ history[i].gen > history[i - 1].gen
      /\ \A j \in (i + 1)..Len(history) : history[j].gen >= history[i].gen

NoDuplicateConfirmedKey ==
  \A i \in 1..Len(history), j \in 1..Len(history) :
    (i # j /\ history[i].key # "rollback" /\ history[j].key # "rollback")
      => history[i].key # history[j].key

ReceiptsConsistent ==
  \A k \in Keys :
    receipts[k] > 0 =>
      LET idx == receipts[k] IN
        /\ idx \in 1..Len(history)
        /\ history[idx].key = k
        /\ history[idx].authorized

Safe ==
  /\ LinearAudit
  /\ MonotonicGeneration
  /\ RewindRetiresPriorGeneration
  /\ NoDuplicateConfirmedKey
  /\ ReceiptsConsistent
=============================================================================
