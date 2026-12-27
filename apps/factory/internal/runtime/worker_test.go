package runtime

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestACPTimeoutStopsSupervisorDescendants(t *testing.T) {
	cwd := t.TempDir()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := ExecuteACP(ctx, ExecuteRequest{Cwd: cwd}, "/bin/sh", "-c", "sleep 30 & printf '%s\\n' \"$!\" > child.pid; wait")
		done <- err
	}()

	var pid int
	for pid <= 0 {
		data, err := os.ReadFile(filepath.Join(cwd, "child.pid"))
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		if strings.HasSuffix(string(data), "\n") {
			pid, err = strconv.Atoi(strings.TrimSpace(string(data)))
			if err != nil || pid <= 0 {
				t.Fatalf("invalid child PID %q: %v", data, err)
			}
			break
		}
		select {
		case err := <-done:
			t.Fatalf("ACP exited before starting its child: %v", err)
		case <-ctx.Done():
			t.Fatal("ACP child did not start")
		case <-time.After(10 * time.Millisecond):
		}
	}
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("ACP child was not running before cancellation: %v", err)
	}
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("cancellation completed the operation")
		}
	case <-time.After(2 * time.Second):
		_ = syscall.Kill(pid, syscall.SIGKILL)
		t.Fatal("ACP did not return after cancellation")
	}

	probe, stopProbe := context.WithTimeout(t.Context(), 2*time.Second)
	defer stopProbe()
	for probe.Err() == nil {
		if syscall.Kill(pid, 0) == syscall.ESRCH {
			return
		}
		// A zombie has stopped running even if its new parent has not reaped it.
		status, err := exec.CommandContext(probe, "ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
		if err == nil && strings.HasPrefix(strings.TrimSpace(string(status)), "Z") {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	t.Fatalf("ACP descendant %d kept running after cancellation", pid)
}

func TestCredentialRepairPreservesRefreshUntilSourceChanges(t *testing.T) {
	home := t.TempDir()
	first := []byte(`{"provider":{"key":"first"}}`)
	if err := refreshCredentials(home, first); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".wld", "auth.json")
	refreshed := []byte(`{"provider":{"key":"refreshed"}}`)
	if err := os.WriteFile(path, refreshed, 0600); err != nil {
		t.Fatal(err)
	}
	if err := refreshCredentials(home, first); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != string(refreshed) {
		t.Fatal("unchanged Secret overwrote refreshed credentials")
	}
	replacement := []byte(`{"provider":{"key":"replacement"}}`)
	if err := refreshCredentials(home, replacement); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != string(replacement) {
		t.Fatal("updated Secret did not repair credentials")
	}
}

func TestACPOnlyExecutesAnAdvertisedFactoryLoop(t *testing.T) {
	const server = `
		IFS= read -r initialize || exit 1
		printf '%s\n' "$initialize" > initialize.json
		printf '{"jsonrpc":"2.0","id":1,"result":%s}\n' "$1"
		if IFS= read -r execute; then
			printf '%s\n' "$execute" > execute.json
			printf '{"jsonrpc":"2.0","id":2,"result":%s}\n' "$2"
		fi
	`
	for _, test := range []struct {
		name            string
		protocolVersion string
		factory         string
		wantExecute     bool
	}{
		{"factory supported with another extension", "1", `,"dev.runwield/factory":{"version":1,"loops":["router"]}`, true},
		{"other extension only", "1", "", false},
		{"unsupported protocol version", "2", `,"dev.runwield/factory":{"version":1,"loops":["router"]}`, false},
		{"unsupported factory version", "1", `,"dev.runwield/factory":{"version":2,"loops":["router"]}`, false},
		{"unsupported factory loop", "1", `,"dev.runwield/factory":{"version":1,"loops":["plan"]}`, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			request := ExecuteRequest{Version: 1, OperationID: "op:router", ProjectID: "project-id", Loop: "router", Cwd: t.TempDir(), Input: Input{Prompt: "Explain Pods"}, Model: "openai/test-model"}
			want := ExecuteResult{Version: 1, OperationID: request.OperationID, ProjectID: request.ProjectID, Loop: request.Loop, Phase: "Completed", Result: TriageResult{RoutingIntent: "INQUIRY", Complexity: "LOW", Summary: "Information request"}}
			receipt, err := json.Marshal(want)
			if err != nil {
				t.Fatal(err)
			}
			initialize := `{"protocolVersion":` + test.protocolVersion + `,"agentCapabilities":{"_meta":{"other/capability":true` + test.factory + `}}}`
			got, err := ExecuteACP(ctx, request, "/bin/sh", "-c", server, "acp-fixture", initialize, string(receipt))
			init := readACPRequest(t, filepath.Join(request.Cwd, "initialize.json"))
			if init.Method != "initialize" || init.ID != 1 || init.JSONRPC != "2.0" {
				t.Fatalf("unexpected initialize request: %+v", init)
			}
			var initParams struct {
				ProtocolVersion    int                        `json:"protocolVersion"`
				ClientCapabilities map[string]json.RawMessage `json:"clientCapabilities"`
				ClientInfo         struct {
					Name string `json:"name"`
				} `json:"clientInfo"`
			}
			if err := json.Unmarshal(init.Params, &initParams); err != nil || initParams.ProtocolVersion != 1 || initParams.ClientCapabilities == nil || initParams.ClientInfo.Name != "runwield-factory" {
				t.Fatalf("unexpected initialize parameters %s: %v", init.Params, err)
			}
			executePath := filepath.Join(request.Cwd, "execute.json")
			if !test.wantExecute {
				if err == nil || !strings.Contains(err.Error(), "does not advertise factory v1 router support") {
					t.Fatalf("expected negotiation refusal, got result %+v and error %v", got, err)
				}
				if _, err := os.Stat(executePath); !os.IsNotExist(err) {
					t.Fatalf("expected refusal before sending execute, got %v", err)
				}
				return
			}
			if err != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("expected matching receipt %+v, got %+v and error %v", want, got, err)
			}
			execute := readACPRequest(t, executePath)
			if execute.Method != "_dev.runwield/factory/execute" || execute.ID != 2 || execute.JSONRPC != "2.0" {
				t.Fatalf("unexpected execute request: %+v", execute)
			}
			var params ExecuteRequest
			if err := json.Unmarshal(execute.Params, &params); err != nil || !reflect.DeepEqual(params, request) {
				t.Fatalf("expected execute parameters %+v, got %+v and error %v", request, params, err)
			}
		})
	}
}

func readACPRequest(t *testing.T, path string) rpcRequest {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var request rpcRequest
	if err := json.Unmarshal(data, &request); err != nil {
		t.Fatal(err)
	}
	return request
}
