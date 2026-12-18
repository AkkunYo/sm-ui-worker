package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func recordSample(t *testing.T, store *StateStore, now time.Time, samples ...TrafficDelta) AgentState {
	t.Helper()
	if err := store.RecordTraffic(now, samples); err != nil {
		t.Fatal(err)
	}
	state, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func TestSixSamplesPerBatchWithRestartAndLostAck(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent-state.json")
	store := NewStateStore(path)
	start := time.Unix(0, 0)
	var first TrafficBatch
	for i := 1; i <= 12; i++ {
		if i == 4 || i == 7 {
			store = NewStateStore(path)
		}
		state := recordSample(t, store, start.Add(time.Duration(i)*30*time.Second),
			TrafficDelta{"alice", 2, 5}, TrafficDelta{"bob", 3, 1})
		if len(state.PendingTraffic) != i/6 {
			t.Fatalf("tick %d: %d pending batches", i, len(state.PendingTraffic))
		}
		if i == 6 {
			first = state.PendingTraffic[0]
			want := []TrafficDelta{{"alice", 12, 30}, {"bob", 18, 6}}
			if first.ID == "" || !reflect.DeepEqual(first.Deltas, want) || state.TrafficWindow != nil {
				t.Fatalf("incorrect totals: %#v", state)
			}
		}
		if i > 6 && !reflect.DeepEqual(state.PendingTraffic[0], first) {
			t.Fatal("unacknowledged batch changed")
		}
	}
	if err := store.AcknowledgeTraffic(first.ID); err != nil {
		t.Fatal(err)
	}
	state := recordSample(t, store, start.Add(10*time.Minute))
	if len(state.PendingTraffic) != 1 || state.PendingTraffic[0].ID == first.ID ||
		!reflect.DeepEqual(state.PendingTraffic[0].Deltas, first.Deltas) {
		t.Fatalf("unexpected second batch: %#v", state)
	}
}

func TestQuietWindowFlushesAndRetriesWithoutLosingNewTraffic(t *testing.T) {
	dir, store := stateFixture(t)
	if err := store.AcknowledgeTraffic("pending"); err != nil {
		t.Fatal(err)
	}
	sample := TrafficDelta{"alice", 12, 30}
	recordSample(t, store, time.Unix(30, 0), sample)
	batch := recordSample(t, store, time.Unix(180, 0)).PendingTraffic[0]
	var attempts int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req SyncRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
		}
		if !reflect.DeepEqual(req.TrafficBatches, []TrafficBatch{batch}) || req.TrafficBatchID != batch.ID {
			t.Errorf("unexpected retries: %#v", req.TrafficBatches)
		}
		attempts++
		if attempts == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		json.NewEncoder(w).Encode(SyncResponse{ProtocolVersion: 2, AcceptedTrafficBatchIDs: []string{batch.ID}})
	}))
	defer server.Close()
	cfg := Config{MasterURL: server.URL, NodeToken: "token", BaseDir: dir}
	syncWithMaster(cfg, 7, store)
	store = NewStateStore(store.path)
	// Leave time for the HTTP round trip even if the wall clock is near a boundary.
	if err := store.Update(func(s *AgentState) error {
		s.TrafficWindow = &TrafficWindow{FlushAt: time.Now().Unix() + 120, Deltas: []TrafficDelta{sample}}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	syncWithMaster(cfg, 7, store)
	state, err := store.Load()
	if err != nil || attempts != 2 || len(state.PendingTraffic) != 0 || state.TrafficWindow == nil ||
		!reflect.DeepEqual(state.TrafficWindow.Deltas, []TrafficDelta{sample}) {
		t.Fatalf("retry lost data: %#v, err=%v", state, err)
	}
}

func TestTrafficRecoversAfterWriteFailure(t *testing.T) {
	store := NewStateStore(filepath.Join(t.TempDir(), "state.json"))
	tmp := store.path + ".tmp"
	if err := os.Mkdir(tmp, 0700); err != nil {
		t.Fatal(err)
	}
	if err := store.RecordTraffic(time.Unix(30, 0), []TrafficDelta{{"alice", 3, 4}}); err == nil {
		t.Fatal("expected write failure")
	}
	if err := os.Remove(tmp); err != nil {
		t.Fatal(err)
	}
	recordSample(t, store, time.Unix(60, 0), TrafficDelta{"alice", 5, 6})
	state := recordSample(t, store, time.Unix(180, 0))
	if got := state.PendingTraffic[0].Deltas[0]; got != (TrafficDelta{"alice", 8, 10}) {
		t.Fatalf("unexpected recovered totals: %#v", got)
	}
}

func TestTrafficSplitsAtControllerLimits(t *testing.T) {
	store := NewStateStore(filepath.Join(t.TempDir(), "agent-state.json"))
	recordSample(t, store, time.Unix(30, 0), TrafficDelta{"alice", maxDeltaBytes - 1, 4})
	state := recordSample(t, store, time.Unix(180, 0), TrafficDelta{"alice", 5, maxDeltaBytes})
	want := []TrafficDelta{{"alice", maxDeltaBytes, maxDeltaBytes}, {"alice", 4, 4}}
	if !reflect.DeepEqual(state.PendingTraffic[0].Deltas, want) {
		t.Fatalf("large deltas were lost: %#v", state)
	}
}

func TestBusyDayPreservesAllSamplesIn480Batches(t *testing.T) {
	store := NewStateStore(filepath.Join(t.TempDir(), "state.json"))
	var batches, up, down int64
	for tick := 1; tick <= 2880; tick++ {
		now := time.Unix(int64(tick)*30+7, 0)
		state := recordSample(t, store, now, TrafficDelta{"alice", 11, 23})
		for _, b := range state.PendingTraffic {
			batches++
			for _, d := range b.Deltas {
				up += d.Uplink
				down += d.Downlink
			}
			if err := store.AcknowledgeTraffic(b.ID); err != nil {
				t.Fatal(err)
			}
		}
	}
	if batches != 480 || up != 2880*11 || down != 2880*23 {
		t.Fatalf("unexpected daily totals: batches=%d up=%d down=%d", batches, up, down)
	}
}
