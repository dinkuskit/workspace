---- MODULE Workspace ----
EXTENDS FiniteSets
Projects == {"launch", "summer"}
Resources == {"design", "coupon", "conversation", "proposal"}
VARIABLES links, records, allowed, opened
vars == <<links, records, allowed, opened>>
Init == /\ links = {}
        /\ records = Resources
        /\ allowed = Resources
        /\ opened = {}
Next == \/ \E pair \in Projects \X Resources :
              /\ pair[2] \in allowed
              /\ links' = links \cup {pair}
              /\ opened' = {}
              /\ UNCHANGED <<records, allowed>>
        \/ \E pair \in links :
              /\ links' = links \ {pair}
              /\ opened' = {}
              /\ UNCHANGED <<records, allowed>>
        \/ \E r \in allowed :
              /\ allowed' = allowed \ {r}
              /\ opened' = {}
              /\ UNCHANGED <<records, links>>
        \/ \E pair \in links :
              /\ pair[2] \in allowed
              /\ opened' = {pair}
              /\ UNCHANGED <<records, links, allowed>>
        \/ UNCHANGED vars
Preserve == records = Resources
Access == opened \subseteq (links \cap (Projects \X allowed))
====
