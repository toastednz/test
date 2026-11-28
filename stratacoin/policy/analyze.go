package policy

import (
	"fmt"
	"sort"
	"strings"

	"stratacoin/sigscheme"
)

// Analysis summarises how much independent cryptography protects a policy.
type Analysis struct {
	Keys        int
	Assumptions []sigscheme.Assumption
	Classes     []sigscheme.Class

	// AssumptionDepth is the minimum number of distinct hardness
	// assumptions an attacker must break to forge a spend.
	AssumptionDepth int
	// ClassDepth is the same, counting whole classes (elliptic-curve,
	// lattice, hash-based) as single targets. This is the conservative
	// number: e.g. a large quantum computer breaks every curve at once.
	ClassDepth int
	// WeakestBreaks lists the smallest sets of assumptions whose break
	// would allow forging a spend.
	WeakestBreaks [][]sigscheme.Assumption

	// QuantumSafe is true if breaking every quantum-vulnerable assumption
	// still does not allow a forgery.
	QuantumSafe bool
	// PostQuantumDepth is the number of further (quantum-resistant)
	// assumptions that must fall once Shor's algorithm is available.
	PostQuantumDepth int
}

// Analyze computes the attack-depth of a policy. Time locks are assumed to
// be satisfiable (an attacker can wait) and key loss is ignored: the question
// is purely "what must an attacker break to forge a spend?"
func Analyze(root *Node) Analysis {
	var a Analysis
	leaves := root.Leaves()
	a.Keys = len(leaves)

	assumpSet := map[sigscheme.Assumption]bool{}
	classOf := map[sigscheme.Assumption]sigscheme.Class{}
	quantum := map[sigscheme.Assumption]bool{}
	for _, l := range leaves {
		s, ok := sigscheme.ByID(l.Scheme)
		if !ok {
			continue
		}
		assumpSet[s.Assumption()] = true
		classOf[s.Assumption()] = s.Class()
		if s.QuantumVulnerable() {
			quantum[s.Assumption()] = true
		}
	}
	for as := range assumpSet {
		a.Assumptions = append(a.Assumptions, as)
	}
	sort.Slice(a.Assumptions, func(i, j int) bool { return a.Assumptions[i] < a.Assumptions[j] })
	classSet := map[sigscheme.Class]bool{}
	for _, as := range a.Assumptions {
		classSet[classOf[as]] = true
	}
	for c := range classSet {
		a.Classes = append(a.Classes, c)
	}
	sort.Slice(a.Classes, func(i, j int) bool { return a.Classes[i] < a.Classes[j] })

	n := len(a.Assumptions)
	forgeable := func(mask int) bool {
		broken := map[sigscheme.Assumption]bool{}
		for i, as := range a.Assumptions {
			if mask&(1<<i) != 0 {
				broken[as] = true
			}
		}
		return canForge(root, broken)
	}

	a.AssumptionDepth = n + 1
	for mask := 0; mask < 1<<n; mask++ {
		if !forgeable(mask) {
			continue
		}
		c := popcount(mask)
		if c < a.AssumptionDepth {
			a.AssumptionDepth = c
			a.WeakestBreaks = nil
		}
		if c == a.AssumptionDepth {
			var set []sigscheme.Assumption
			for i, as := range a.Assumptions {
				if mask&(1<<i) != 0 {
					set = append(set, as)
				}
			}
			a.WeakestBreaks = append(a.WeakestBreaks, set)
		}
	}

	// Class depth: break whole classes at a time.
	a.ClassDepth = len(a.Classes) + 1
	for mask := 0; mask < 1<<len(a.Classes); mask++ {
		bm := 0
		for i, as := range a.Assumptions {
			for j, c := range a.Classes {
				if mask&(1<<j) != 0 && classOf[as] == c {
					bm |= 1 << i
				}
			}
		}
		if forgeable(bm) && popcount(mask) < a.ClassDepth {
			a.ClassDepth = popcount(mask)
		}
	}

	// Post-quantum view.
	qmask := 0
	for i, as := range a.Assumptions {
		if quantum[as] {
			qmask |= 1 << i
		}
	}
	a.QuantumSafe = !forgeable(qmask)
	a.PostQuantumDepth = 0
	if a.QuantumSafe {
		a.PostQuantumDepth = n + 1
		for mask := 0; mask < 1<<n; mask++ {
			if mask&qmask != qmask || !forgeable(mask) {
				continue
			}
			if d := popcount(mask &^ qmask); d < a.PostQuantumDepth {
				a.PostQuantumDepth = d
			}
		}
	}
	return a
}

func canForge(n *Node, broken map[sigscheme.Assumption]bool) bool {
	switch n.Kind {
	case KindKey:
		s, ok := sigscheme.ByID(n.Scheme)
		return ok && broken[s.Assumption()]
	case KindAfter:
		return true
	case KindAll:
		for _, c := range n.Children {
			if !canForge(c, broken) {
				return false
			}
		}
		return true
	case KindThreshold:
		k := 0
		for _, c := range n.Children {
			if canForge(c, broken) {
				k++
			}
		}
		return k >= n.K
	}
	return false
}

func popcount(x int) int {
	c := 0
	for ; x != 0; x &= x - 1 {
		c++
	}
	return c
}

// Report renders an Analysis as text.
func (a Analysis) Report() string {
	var b strings.Builder
	fmt.Fprintf(&b, "keys:                %d\n", a.Keys)
	fmt.Fprintf(&b, "assumptions:         %v\n", a.Assumptions)
	fmt.Fprintf(&b, "classes:             %v\n", a.Classes)
	fmt.Fprintf(&b, "assumption depth:    %d  (distinct hardness assumptions an attacker must break)\n", a.AssumptionDepth)
	fmt.Fprintf(&b, "class depth:         %d  (whole maths families an attacker must break)\n", a.ClassDepth)
	for _, w := range a.WeakestBreaks {
		fmt.Fprintf(&b, "weakest break:       %v\n", w)
	}
	if a.QuantumSafe {
		fmt.Fprintf(&b, "quantum:             SAFE - after Shor, %d more assumption(s) must still fall\n", a.PostQuantumDepth)
	} else {
		fmt.Fprintf(&b, "quantum:             VULNERABLE - a large quantum computer alone can forge a spend\n")
	}
	return b.String()
}
