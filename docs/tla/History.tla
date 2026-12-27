---------------------------- MODULE History ----------------------------
EXTENDS Naturals, Sequences
Editors == {"one", "two"}
Pins == {"spring", "summer"}
Idle == [base |-> 0, pin |-> "idle"]
VARIABLES linked, editors, pending, history
vars == <<linked, editors, pending, history>>
Init ==
  /\ linked = Pins /\ editors = Editors
  /\ pending = [e \in Editors |-> Idle] /\ history = <<>>

Prepare(e,p) ==
  /\ e \in editors /\ p \in linked
  /\ pending' = [pending EXCEPT ![e] = [base |-> Len(history), pin |-> p]]
  /\ UNCHANGED <<history, linked, editors>>

\* A single atomic ref update after validating the prepared object.
\* A lost reply leaves the old expected head on the retrying client.
Advance(e) ==
  /\ pending[e] # Idle
  /\ LET p == pending[e] IN
      /\ e \in editors /\ p.pin \in linked
      /\ p.base = Len(history) /\ Len(history) < 3
      /\ IF Len(history) = 0 THEN TRUE ELSE history[Len(history)].pin # p.pin
      /\ history' = Append(history, [pin |-> p.pin, parent |-> p.base,
           authorized |-> e \in editors /\ p.pin \in linked])
  /\ UNCHANGED <<pending, linked, editors>>

Next ==
  \/ \E e \in Editors :
      \/ \E p \in Pins : Prepare(e,p)
      \/ Advance(e)
      \/ /\ pending' = [pending EXCEPT ![e] = Idle]
         /\ UNCHANGED <<history, linked, editors>>
      \/ /\ editors' = editors \ {e}
         /\ UNCHANGED <<history, linked, pending>>
  \/ \E p \in Pins :
      /\ linked' = linked \ {p}
      /\ UNCHANGED <<history, editors, pending>>

Safe == \A i \in 1..Len(history) :
  /\ history[i].authorized
  /\ history[i].parent = i - 1
  /\ IF i = 1 THEN TRUE ELSE history[i-1].pin # history[i].pin
=============================================================================
