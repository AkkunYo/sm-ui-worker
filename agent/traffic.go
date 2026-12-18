package main

import "time"

const (
	trafficInterval = 3 * time.Minute
	// Keep each entry within the v2 controller's validation limits.
	maxDeltaBytes  int64 = 500 * 1024 * 1024 * 1024
	maxBatchDeltas       = 256
)

// Only this open window is mutable. Once queued, even a lost response must
// cause the exact same batch ID and byte counts to be retried.
type TrafficWindow struct {
	FlushAt int64          `json:"flush_at"`
	Deltas  []TrafficDelta `json:"deltas"`
}

func (w *TrafficWindow) add(d TrafficDelta) {
	for i := range w.Deltas {
		current := &w.Deltas[i]
		if current.Username == d.Username {
			up := min(d.Uplink, maxDeltaBytes-current.Uplink)
			down := min(d.Downlink, maxDeltaBytes-current.Downlink)
			current.Uplink += up
			current.Downlink += down
			d.Uplink -= up
			d.Downlink -= down
		}
	}
	for d.Uplink > 0 || d.Downlink > 0 {
		part := TrafficDelta{Username: d.Username, Uplink: min(d.Uplink, maxDeltaBytes), Downlink: min(d.Downlink, maxDeltaBytes)}
		w.Deltas = append(w.Deltas, part)
		d.Uplink -= part.Uplink
		d.Downlink -= part.Downlink
	}
}

// RecordTraffic checkpoints every sample, including while the controller is
// unreachable. Empty ticks must still close a window after traffic stops.
func (s *StateStore) RecordTraffic(now time.Time, samples []TrafficDelta) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.unsavedTraffic = append(s.unsavedTraffic, samples...)
	state, err := s.loadLocked()
	if err != nil {
		return err
	}
	w := state.TrafficWindow
	if w == nil {
		if len(s.unsavedTraffic) == 0 {
			return nil
		}
		// Align to fixed windows so heartbeat jitter cannot accumulate.
		w = &TrafficWindow{FlushAt: now.Truncate(trafficInterval).Add(trafficInterval).Unix()}
		state.TrafficWindow = w
	}
	for _, d := range s.unsavedTraffic {
		w.add(d)
	}
	// A clock correction must not strand a window in the distant future.
	if now.Unix() >= w.FlushAt || w.FlushAt > now.Add(trafficInterval).Unix() {
		for len(w.Deltas) > 0 {
			id, err := newBatchID()
			if err != nil {
				return err
			}
			n := min(len(w.Deltas), maxBatchDeltas)
			state.PendingTraffic = append(state.PendingTraffic, TrafficBatch{ID: id, Deltas: w.Deltas[:n]})
			w.Deltas = w.Deltas[n:]
		}
		state.TrafficWindow = nil
	} else if len(s.unsavedTraffic) == 0 {
		return nil
	}
	if err := s.saveLocked(state); err != nil {
		return err
	}
	s.unsavedTraffic = nil
	return nil
}
