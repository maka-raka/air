import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  PushEvidence,
  PushProposal,
} from "../github/push-authorization-policy.js";
import { TrustedPushValidationPipeline } from "./trusted-push-validation-pipeline.js";
import {
  BrokerFailure,
  TrustedPushBroker,
  TrustedPushEvidenceProvider,
} from "./trusted-push-broker.js";

const Head = "a".repeat(40);
const Next = "b".repeat(40);
const Proposal: PushProposal = {
  repositoryId: 42,
  issue: 42,
  ref: "refs/heads/air/issue-42",
  expectedHead: Head,
  newHead: Next,
  changedPaths: [],
};
const Evidence: PushEvidence = {
  authorized: true,
  repositoryId: 42,
  issue: 42,
  ref: Proposal.ref,
  currentHead: Head,
  approvedCommit: Next,
};

class EvidenceStub extends TrustedPushEvidenceProvider {
  constructor(
    private readonly result: PushEvidence | null,
    private readonly fails = false,
  ) {
    super();
  }

  override async load(): Promise<PushEvidence | null> {
    if (this.fails) throw new Error("unavailable");
    return this.result;
  }
}

class ValidationStub extends TrustedPushValidationPipeline {
  constructor(private readonly fails = false) {
    super();
  }

  override async validate() {
    if (this.fails) throw new Error("validation failed");
    return { allowed: true as const };
  }
}

const Session = {
  bundlePath: "/staged-bundle",
  repository: "/quarantine",
  async dispose() {},
};
const Sessions = {
  async open() {
    return Session;
  },
};

const Request = {
  bundlePath: "/bundle",
  proposal: Proposal,
};

test("broker fails closed when evidence is absent", async () => {
  const broker = new TrustedPushBroker(new EvidenceStub(null), Sessions);
  assert.deepEqual(await broker.evaluate(Request), {
    allowed: false,
    reason: BrokerFailure.EvidenceUnavailable,
  });
});

test("broker fails closed when evidence provider throws", async () => {
  const broker = new TrustedPushBroker(new EvidenceStub(null, true), Sessions);
  assert.deepEqual(await broker.evaluate(Request), {
    allowed: false,
    reason: BrokerFailure.EvidenceUnavailable,
  });
});

test("broker fails closed when validation throws", async () => {
  const broker = new TrustedPushBroker(
    new EvidenceStub(Evidence),
    Sessions,
    new ValidationStub(true),
  );
  assert.deepEqual(await broker.evaluate(Request), {
    allowed: false,
    reason: BrokerFailure.ValidationFailed,
  });
});

test("broker delegates trusted evidence to validation", async () => {
  const broker = new TrustedPushBroker(
    new EvidenceStub(Evidence),
    Sessions,
    new ValidationStub(),
  );
  assert.deepEqual(await broker.evaluate(Request), { allowed: true });
});

test("publish fails closed unless a privileged publisher is supplied", async () => {
  const broker = new TrustedPushBroker(
    new EvidenceStub(Evidence),
    Sessions,
    new ValidationStub(),
  );
  assert.deepEqual(await broker.publish(Request), {
    allowed: false,
    reason: BrokerFailure.PublicationFailed,
  });
});

test("unavailable authorization never calls the publisher", async () => {
  let called = false;
  const broker = new TrustedPushBroker(
    new EvidenceStub(null),
    Sessions,
    new ValidationStub(),
    {
      async publish() {
        called = true;
        return true;
      },
    },
  );
  assert.deepEqual(await broker.publish(Request), {
    allowed: false,
    reason: BrokerFailure.EvidenceUnavailable,
  });
  assert.equal(called, false);
});

test("publisher transport failure is not reported as success", async () => {
  const broker = new TrustedPushBroker(
    new EvidenceStub(Evidence),
    Sessions,
    new ValidationStub(),
    {
      async publish() {
        throw new Error("transport lost");
      },
    },
  );
  assert.deepEqual(await broker.publish(Request), {
    allowed: false,
    reason: BrokerFailure.PublicationFailed,
  });
});

test("publication uses the immutable proposal captured before validation", async () => {
  const input = { ...Request, proposal: { ...Proposal } };
  const evidence = new (class extends TrustedPushEvidenceProvider {
    override async load() {
      input.proposal.newHead = "c".repeat(40);
      input.bundlePath = "/other";
      return Evidence;
    }
  })();
  const broker = new TrustedPushBroker(
    evidence,
    Sessions,
    new ValidationStub(),
    {
      async publish(quarantine, proposal) {
        assert.equal(quarantine, Session.repository);
        assert.equal(proposal.newHead, Proposal.newHead);
        assert.deepEqual(proposal.changedPaths, []);
        return true;
      },
    },
  );
  assert.deepEqual(await broker.publish(input), { allowed: true });
});

test("broker rechecks approval after quarantine validation to deny expiry before publication", async () => {
  let reads = 0;
  let published = false;
  const provider = new (class extends TrustedPushEvidenceProvider {
    override async load() {
      reads += 1;
      return reads === 1 ? Evidence : null;
    }
  })();
  const broker = new TrustedPushBroker(
    provider,
    Sessions,
    new ValidationStub(),
    {
      async publish() {
        published = true;
        return true;
      },
    },
  );
  assert.deepEqual(await broker.publish(Request), {
    allowed: false,
    reason: BrokerFailure.EvidenceUnavailable,
  });
  assert.equal(reads, 2);
  assert.equal(published, false);
});

test("denied evidence never allocates a quarantine", async () => {
  let opened = false;
  const sessions = {
    async open() {
      opened = true;
      return Session;
    },
  };
  const broker = new TrustedPushBroker(
    new EvidenceStub({ ...Evidence, authorized: false }),
    sessions,
    new ValidationStub(),
  );
  assert.equal((await broker.evaluate(Request)).allowed, false);
  assert.equal(opened, false);
});

test("quarantine allocation failure denies publication", async () => {
  const broker = new TrustedPushBroker(
    new EvidenceStub(Evidence),
    {
      async open() {
        throw new Error("staging unavailable");
      },
    },
    new ValidationStub(),
    {
      async publish() {
        assert.fail("must not publish");
      },
    },
  );
  assert.deepEqual(await broker.publish(Request), {
    allowed: false,
    reason: BrokerFailure.QuarantineUnavailable,
  });
});

test("cleanup happens after failed validation and failed publication", async () => {
  for (const validationFails of [true, false]) {
    let disposed = false;
    const broker = new TrustedPushBroker(
      new EvidenceStub(Evidence),
      {
        async open() {
          return {
            ...Session,
            async dispose() {
              disposed = true;
            },
          };
        },
      },
      new ValidationStub(validationFails),
      {
        async publish() {
          throw new Error("transport unavailable");
        },
      },
    );
    assert.equal((await broker.publish(Request)).allowed, false);
    assert.equal(disposed, true);
  }
});

test("cleanup failure after publication is distinguishable from a denied push", async () => {
  const broker = new TrustedPushBroker(
    new EvidenceStub(Evidence),
    {
      async open() {
        return {
          ...Session,
          async dispose() {
            throw new Error("cleanup failed");
          },
        };
      },
    },
    new ValidationStub(),
    {
      async publish() {
        return true;
      },
    },
  );
  assert.deepEqual(await broker.publish(Request), {
    allowed: false,
    reason: BrokerFailure.QuarantineCleanupFailed,
  });
});
