package acp

import (
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

func loadFrame(id int, session string) []byte {
	return []byte(`{"jsonrpc":"2.0","id":` + string(rune('0'+id)) + `,"method":"session/load","params":{"sessionId":"` + session + `"}}`)
}

// A child session load (loadChildSession) shares the connection with the
// parent's. The observation is keyed to the parent's own request, so a child
// load sent while the parent replay is in flight neither hides the parent's
// error response nor lends its own answer to the parent.
func TestLoadWireObservationIsPerSessionAcrossInterleavedChildLoads(t *testing.T) {
	transport, _, _ := newLegacyACPTransport(nopWriteCloser{})
	transport.noteOutboundLoad(loadFrame(1, "parent"))
	transport.noteOutboundLoad(loadFrame(2, "child"))

	if answered, _ := transport.loadAnswer("parent"); answered {
		t.Fatal("parent reported answered before any response")
	}
	transport.noteLoadResponse([]byte("1"), acpsdk.NewInternalError(nil).Code)
	if answered, code := transport.loadAnswer("parent"); !answered || code != -32603 {
		t.Fatalf("parent answer = %v, %d; want its own -32603 response", answered, code)
	}
	if answered, _ := transport.loadAnswer("child"); answered {
		t.Fatal("the parent's response was credited to the child load")
	}
	transport.noteLoadResponse([]byte("2"), 0)
	if answered, code := transport.loadAnswer("parent"); !answered || code != -32603 {
		t.Fatalf("parent answer changed to %v, %d after the child's response", answered, code)
	}
	if answered, code := transport.loadAnswer("child"); !answered || code != 0 {
		t.Fatalf("child answer = %v, %d; want its own success", answered, code)
	}
}
