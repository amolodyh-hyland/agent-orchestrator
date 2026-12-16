package domain

import (
	"encoding/json"
	"time"
)

// OuterMailboxSpec is a mailbox message to append, or the id of one to receipt.
type OuterMailboxSpec struct {
	ID   string `json:"id"`
	Text string `json:"text,omitempty"`
}

// OuterMailboxMessage is one stored coordinator mailbox message with its ordering and provenance.
type OuterMailboxMessage struct {
	Sequence        int64         `json:"sequence"`
	ID              string        `json:"id"`
	ProjectID       string        `json:"projectId"`
	CoordinatorID   SessionID     `json:"coordinatorId"`
	SenderID        SessionID     `json:"senderId"`
	RecipientID     SessionID     `json:"recipientId"`
	Direction       string        `json:"direction"`
	Text            string        `json:"text"`
	RequestID       string        `json:"requestId,omitempty"`
	PlanID          string        `json:"planId,omitempty"`
	ActionID        string        `json:"actionId,omitempty"`
	Sources         []OuterSource `json:"sources"`
	RecordedAt      time.Time     `json:"recordedAt"`
	ReceiptActionID string        `json:"receiptActionId,omitempty"`
	AcknowledgedBy  SessionID     `json:"acknowledgedBy,omitempty"`
	AcknowledgedAt  time.Time     `json:"acknowledgedAt"`
}

// OuterMailboxFact summarizes a mailbox message and its sources as an outer fact.
func OuterMailboxFact(m OuterMailboxMessage) OuterFact {
	sources := []string{m.ProjectID}
	unknown := false
	for _, s := range m.Sources {
		sources = append(sources, s.Sources...)
		if s.ProjectID != "" {
			sources = append(sources, s.ProjectID)
		}
		unknown = unknown || s.Unknown
	}
	data, _ := json.Marshal(m)
	return OuterFact{Source: OuterSource{ProjectID: m.ProjectID, Kind: "mailbox", ID: m.ID, Revision: m.Sequence, SourceAt: m.RecordedAt, Sources: sources, Unknown: unknown}, Summary: string(data), State: "inert", Receipt: string(m.AcknowledgedBy)}
}
