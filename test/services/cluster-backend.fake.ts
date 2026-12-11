import type {ClusterBackend} from "../../src/ts/services/admin/cluster-control-plane.service";

/** An in-memory stand-in for the shared store: one instance of it is "Valkey" for several control planes. */
export class FakeClusterBackend {
  state: string | null = null;
  commands: Array<{seq: number; command: string}> = [];
  heartbeats = new Map<string, string>();
  seq = 0;
  /** While true every call fails like a store that cannot be reached. */
  down = false;
  /** Number of the next compare-and-set calls that lose the race, as if another writer got in between. */
  casConflicts = 0;
  calls: string[] = [];
  ttls: number[] = [];
  /** Called with the value `readState` is about to return, before it returns: lets a test hold a read while a write happens. */
  onReadState?: (value: string | null) => Promise<void>;

  private guard(name: string): void {
    this.calls.push(name);
    if (this.down) throw Object.assign(new Error("connection refused 10.0.0.5"), {name: "ClosingError"});
  }

  /** A handle for one control plane; they all share the data above. */
  connection(): ClusterBackend {
    return {
      readState: async () => {
        this.guard("readState");
        const value = this.state;
        await this.onReadState?.(value);
        return value;
      },
      compareAndSetState: async (expected, next) => {
        this.guard("compareAndSetState");
        if (this.casConflicts > 0) { this.casConflicts--; return false; }
        if (this.state !== expected) return false;
        this.state = next;
        return true;
      },
      heartbeat: async (id, report, ttlMs) => { this.guard("heartbeat"); this.ttls.push(ttlMs); this.heartbeats.set(id, report); },
      instances: async () => { this.guard("instances"); return [...this.heartbeats.values()]; },
      addCommand: async (command) => { this.guard("addCommand"); this.commands.push({seq: ++this.seq, command}); return this.seq; },
      commandsSince: async (seq) => { this.guard("commandsSince"); return this.commands.filter(entry => entry.seq > seq); },
      commandHead: async () => { this.guard("commandHead"); return this.seq; },
      close: async () => { this.calls.push("close"); },
    };
  }
}
