import { beforeAll, describe, it } from "vitest";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { deleteObject, getBytes, ref, uploadBytes } from "firebase/storage";
import { readFileSync } from "node:fs";
import { FIREBASE_DEV_PROJECT_ID } from "./projectIds";

// Suite B (#176) — member/owner/super_admin matrix for storage.rules.
//
// The Storage emulator cannot evaluate cross-service firestore.get() (the
// membership source), does not reliably populate request.resource.contentType,
// and cannot discriminate create-vs-update on re-uploads to an existing path
// (see storage.rules.emulator for the original e2e note). To still prove the
// production LOGIC — paths, owner-vs-member distinctions, size caps, file
// name guards, create-only PDFs, public reads — this suite loads a copy of
// storage.rules where ONLY those emulator-blind fragments are replaced:
//
//   1. The three membership functions → synthetic auth-claims stubs
//      (request.auth.token.memberOf/ownerOf/isSuperAdmin), which are
//      logically equivalent to the firestore.get() reads they mirror.
//   2. The two contentType guards → removed (the emulator does not populate
//      contentType reliably).
//
// Everything else is the real production file. If storage.rules drifts, the
// exact-match transform below throws with a clear message, so this suite can
// never silently test an outdated shape. In production the contentType guards
// and the firestore.get() membership are enforced — they are verified by this
// drift guard (presence) plus code review, not by emulator evaluation.

const REAL_RULES = readFileSync("storage.rules", "utf8");

function mustReplaceExactlyOnce(
  source: string,
  before: string,
  after: string,
  what: string,
  /** Guards that legitimately repeat across blocks (e.g. #655 expense
   * receipts reuse the PDF allowlist) declare their exact expected count —
   * any other drift still fails loudly. */
  expected = 1,
): string {
  const count = source.split(before).length - 1;
  if (count !== expected) {
    throw new Error(
      `storage.rules drifted (${what}: ${count} matches, expected ${expected}). ` +
        "Update the stub in storage.rules.matrix.test.ts to mirror the real file."
    );
  }
  return source.split(before).join(after);
}

function membershipStubbedRules(src: string): string {
  src = mustReplaceExactlyOnce(
    src,
    `    function isSuperAdmin() {
      return request.auth != null
        && firestore.get(/databases/(default)/documents/users/$(request.auth.uid)).data.role == 'super_admin';
    }`,
    `    function isSuperAdmin() {
      return request.auth != null && request.auth.token.isSuperAdmin == true;
    }`,
    "isSuperAdmin"
  );
  src = mustReplaceExactlyOnce(
    src,
    `    function isStoreMember(storeId) {
      return isSuperAdmin()
        || (request.auth != null
        && firestore.get(/databases/(default)/documents/adminStores/$(storeId)).data.memberUids.hasAny([request.auth.uid]));
    }`,
    `    function isStoreMember(storeId) {
      return isSuperAdmin()
        || (request.auth != null
        && request.auth.token.memberOf.hasAny([storeId]));
    }`,
    "isStoreMember"
  );
  src = mustReplaceExactlyOnce(
    src,
    `    function isStoreOwner(storeId) {
      return isSuperAdmin()
        || (request.auth != null
        && firestore.get(/databases/(default)/documents/adminStores/$(storeId)).data.ownerUid == request.auth.uid);
    }`,
    `    function isStoreOwner(storeId) {
      return isSuperAdmin()
        || (request.auth != null
        && request.auth.token.ownerOf == storeId);
    }`,
    "isStoreOwner"
  );
  // Emulator-blind contentType guards. Their PRESENCE in the real file is
  // pinned by the two assertions below, so removing them from storage.rules
  // fails this suite loudly instead of weakening production silently.
  // Two guards share this fragment: supplier PDFs (#176 purchases) and the
  // #655 expense receipts — both private evidence, both pdf-allowlisted.
  src = mustReplaceExactlyOnce(
    src,
    `        && request.resource.contentType == 'application/pdf'
`,
    "",
    "pdf contentType guard",
    2
  );
  src = mustReplaceExactlyOnce(
    src,
    `        && (request.resource.contentType == 'image/jpeg'
            || request.resource.contentType == 'image/png'
            || request.resource.contentType == 'image/webp')
`,
    "",
    "image contentType guard"
  );
  return src;
}

// Drift guards: the production rules MUST keep the emulator-blind guards the
// stub above removes — contentType allowlists for images and PDFs.
// Runs even without an emulator: these are pure file-content drift guards.
describe("storage.rules — emulator-blind guards still present in the real file", () => {
    it("keeps the image contentType allowlist", () => {
      if (!REAL_RULES.includes("request.resource.contentType == 'image/jpeg'")) {
        throw new Error("storage.rules no longer restricts image contentType: check the guard.");
      }
    });
    it("keeps the PDF contentType guard", () => {
      if (!REAL_RULES.includes("request.resource.contentType == 'application/pdf'")) {
        throw new Error("storage.rules no longer requires application/pdf for purchases: check the guard.");
      }
    });
    it("purchases allow ONLY read/create/delete (immutable evidence)", () => {
      const block = REAL_RULES.match(/match \/purchases\/\{storeId\}\/\{fileName\} \{([\s\S]*?)\n    \}/);
      if (!block) throw new Error("purchases block not found in storage.rules");
      // Exact verb set: catches "allow update", "allow create, update",
      // "allow write" and any other drift in one assertion.
      const verbs = Array.from(block[1].matchAll(/allow ([a-z, ]+):/g)).map((m) => m[1].replace(/\s|,/g, ""));
      expect(verbs.sort()).toEqual(["create", "delete", "read"]);
    });
    it("#655 expense receipts keep the same immutable-evidence verb set", () => {
      const block = REAL_RULES.match(/match \/expenses\/\{storeId\}\/\{expenseId\}\/\{fileName\} \{([\s\S]*?)\n    \}/);
      if (!block) throw new Error("#655 expenses receipts block not found in storage.rules");
      const verbs = Array.from(block[1].matchAll(/allow ([a-z, ]+):/g)).map((m) => m[1].replace(/\s|,/g, ""));
      expect(verbs.sort()).toEqual(["create", "delete", "read"]);
    });
  }
);

let env: RulesTestEnvironment;

const PROJ = FIREBASE_DEV_PROJECT_ID;

// One outer gated suite: env init must NOT run when the storage emulator is
// absent (plain `npm run test` skips the whole matrix instead of hanging).
describe.skipIf(!process.env.FIREBASE_STORAGE_EMULATOR_HOST)("storage.rules matrix — #176", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: PROJ,
      storage: { rules: membershipStubbedRules(REAL_RULES) },
    });
  });

const MAX = 16 * 1024 * 1024;
const IMG_MAX = 5 * 1024 * 1024;
const PDF_MAX = 10 * 1024 * 1024;

// Synthetic membership mirroring the adminStores control plane the stub
// replaces: u_m1 is a plain member of s1, u_o1 owns s1, u_m2 owns s2 only,
// u_sa is the platform super_admin.
const anon = () => env.unauthenticatedContext().storage();
const member1 = () => env.authenticatedContext("u_m1", { memberOf: ["s1"] }).storage();
const owner1 = () => env.authenticatedContext("u_o1", { memberOf: ["s1"], ownerOf: "s1" }).storage();
const member2 = () => env.authenticatedContext("u_m2", { memberOf: ["s2"], ownerOf: "s2" }).storage();
const superAdmin = () => env.authenticatedContext("u_sa", { isSuperAdmin: true }).storage();

const jpg = (size = 8) => new Uint8Array(size);

describe(
  "storage.rules matrix — purchases PDFs (private, create-only)",
  () => {
    it("a store member can upload and read their store's purchase PDF", async () => {
      await assertSucceeds(
        uploadBytes(ref(member1(), "purchases/s1/order-1.pdf"), jpg(16), {
          contentType: "application/pdf",
        })
      );
      await assertSucceeds(getBytes(ref(member1(), "purchases/s1/order-1.pdf"), MAX));
    });

    it("another store's member cannot read or write purchase PDFs", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await uploadBytes(ref(ctx.storage(), "purchases/s1/order-2.pdf"), jpg(16), {
          contentType: "application/pdf",
        });
      });
      await assertFails(getBytes(ref(member2(), "purchases/s1/order-2.pdf"), MAX));
      await assertFails(
        uploadBytes(ref(member2(), "purchases/s1/intruso.pdf"), jpg(16), {
          contentType: "application/pdf",
        })
      );
    });

    it("a non-.pdf file name is rejected", async () => {
      await assertFails(
        uploadBytes(ref(member1(), "purchases/s1/order.exe"), jpg(16), {
          contentType: "application/pdf",
        })
      );
    });

    it("PDFs above 10MB are rejected", async () => {
      await assertFails(
        uploadBytes(ref(member1(), "purchases/s1/grande.pdf"), new Uint8Array(PDF_MAX + 1), {
          contentType: "application/pdf",
        })
      );
    });

    // NOTE: purchase-PDF immutability (no `allow update`) cannot be proven in
    // the emulator — a re-upload to an existing path is evaluated as another
    // create there, not as an update, so the rewrite would wrongly succeed.
    // The contract is pinned statically by the no-update drift guard below.

    it("the platform super_admin can read any store's purchase PDF", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await uploadBytes(ref(ctx.storage(), "purchases/s1/orden-5.pdf"), jpg(16), {
          contentType: "application/pdf",
        });
      });
      await assertSucceeds(getBytes(ref(superAdmin(), "purchases/s1/orden-5.pdf"), MAX));
    });

    it("only the owner can delete a purchase PDF", async () => {
      await assertSucceeds(
        uploadBytes(ref(owner1(), "purchases/s1/orden-4.pdf"), jpg(16), {
          contentType: "application/pdf",
        })
      );
      await assertFails(deleteObject(ref(member1(), "purchases/s1/orden-4.pdf")));
      await assertSucceeds(deleteObject(ref(owner1(), "purchases/s1/orden-4.pdf")));
    });
  }
);

describe(
  "storage.rules matrix — #655 expense receipts (private evidence, member write, owner delete)",
  () => {
    it("a store member attaches a PDF receipt to an expense", async () => {
      await assertSucceeds(
        uploadBytes(ref(member1(), "expenses/s1/exp-1/recibo.pdf"), jpg(16), {
          contentType: "application/pdf",
        })
      );
      await assertSucceeds(getBytes(ref(member1(), "expenses/s1/exp-1/recibo.pdf"), MAX));
    });

    it("a store member attaches an image receipt (.jpg name, within 5MB)", async () => {
      await assertSucceeds(
        uploadBytes(ref(member1(), "expenses/s1/exp-2/foto.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
    });

    it("another store's member can neither write nor read here", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await uploadBytes(ref(ctx.storage(), "expenses/s1/exp-3/recibo.pdf"), jpg(16), {
          contentType: "application/pdf",
        });
      });
      await assertFails(
        uploadBytes(ref(member2(), "expenses/s1/exp-3/intruso.pdf"), jpg(16), {
          contentType: "application/pdf",
        })
      );
      await assertFails(getBytes(ref(member2(), "expenses/s1/exp-3/recibo.pdf"), MAX));
    });

    it("a PDF above 10MB is rejected", async () => {
      await assertFails(
        uploadBytes(ref(member1(), "expenses/s1/exp-4/grande.pdf"), new Uint8Array(PDF_MAX + 1), {
          contentType: "application/pdf",
        })
      );
    });

    it("an image above 5MB is rejected", async () => {
      await assertFails(
        uploadBytes(ref(member1(), "expenses/s1/exp-4/grande.jpg"), new Uint8Array(IMG_MAX + 1), {
          contentType: "image/jpeg",
        })
      );
    });

    it("wrong extensions are rejected (image must be .jpg, pdf must be .pdf)", async () => {
      await assertFails(
        uploadBytes(ref(member1(), "expenses/s1/exp-5/foto.png"), jpg(16), {
          contentType: "image/png",
        })
      );
      // A pdf upload under a non-.pdf name fails both branches (validImage
      // needs the .jpg name; the pdf branch needs the .pdf name). The
      // mime/name CROSS-match (pdf bytes under a .jpg name) is emulator-
      // blind here — production rejects it via the contentType guard whose
      // presence the drift guard above pins.
      await assertFails(
        uploadBytes(ref(member1(), "expenses/s1/exp-5/recibo.txt"), jpg(16), {
          contentType: "application/pdf",
        })
      );
    });

    it("only the owner can delete a receipt; the member cannot rewrite evidence", async () => {
      await assertSucceeds(
        uploadBytes(ref(member1(), "expenses/s1/exp-6/recibo.pdf"), jpg(16), {
          contentType: "application/pdf",
        })
      );
      await assertFails(deleteObject(ref(member1(), "expenses/s1/exp-6/recibo.pdf")));
      await assertSucceeds(deleteObject(ref(owner1(), "expenses/s1/exp-6/recibo.pdf")));
    });

    it("the platform super_admin can read any store's receipt", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await uploadBytes(ref(ctx.storage(), "expenses/s2/exp-7/recibo.pdf"), jpg(16), {
          contentType: "application/pdf",
        });
      });
      await assertSucceeds(getBytes(ref(superAdmin(), "expenses/s2/exp-7/recibo.pdf"), MAX));
    });
  }
);

describe(
  "storage.rules matrix — product photos (public read, member write)",
  () => {
    it("anonymous can read; a member can upload, rewrite and delete", async () => {
      await assertSucceeds(
        uploadBytes(ref(member1(), "products/s1/collar-1.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
      await assertSucceeds(getBytes(ref(anon(), "products/s1/collar-1.jpg"), MAX));
      // create,update: a member may replace their own store's photo.
      await assertSucceeds(
        uploadBytes(ref(member1(), "products/s1/collar-1.jpg"), jpg(32), {
          contentType: "image/jpeg",
        })
      );
      await assertSucceeds(deleteObject(ref(member1(), "products/s1/collar-1.jpg")));
    });

    it("another store's member cannot write here", async () => {
      await assertFails(
        uploadBytes(ref(member2(), "products/s1/intruso.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
    });

    it("a non-.jpg file name is rejected", async () => {
      await assertFails(
        uploadBytes(ref(member1(), "products/s1/foto.png"), jpg(16), {
          contentType: "image/png",
        })
      );
    });

    it("images above 5MB are rejected", async () => {
      await assertFails(
        uploadBytes(ref(member1(), "products/s1/grande.jpg"), new Uint8Array(IMG_MAX + 1), {
          contentType: "image/jpeg",
        })
      );
    });

    it("the platform super_admin can operate any store's photos", async () => {
      await assertSucceeds(
        uploadBytes(ref(superAdmin(), "products/s2/sa.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
      await assertSucceeds(deleteObject(ref(superAdmin(), "products/s2/sa.jpg")));
    });
  }
);

describe(
  "storage.rules matrix — category images mirror product rules",
  () => {
    it("member of the store writes; other store's member cannot", async () => {
      await assertSucceeds(
        uploadBytes(ref(member1(), "categories/s1/anillos-1.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
      await assertFails(
        uploadBytes(ref(member2(), "categories/s1/intruso.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
    });
  }
);

describe(
  "storage.rules matrix — storefront images are OWNER-only",
  () => {
    it("a plain member cannot write or delete the storefront", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await uploadBytes(ref(ctx.storage(), "storefront/s1/brand.jpg"), jpg(16), {
          contentType: "image/jpeg",
        });
      });
      await assertFails(
        uploadBytes(ref(member1(), "storefront/s1/otra.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
      await assertFails(deleteObject(ref(member1(), "storefront/s1/brand.jpg")));
    });

    it("the owner of ANOTHER store cannot write this storefront", async () => {
      await assertFails(
        uploadBytes(ref(member2(), "storefront/s1/intruso.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
    });

    it("the owner manages the storefront and anyone can read it", async () => {
      await assertSucceeds(
        uploadBytes(ref(owner1(), "storefront/s1/brand-2.jpg"), jpg(16), {
          contentType: "image/jpeg",
        })
      );
      await assertSucceeds(getBytes(ref(anon(), "storefront/s1/brand-2.jpg"), MAX));
      await assertSucceeds(deleteObject(ref(owner1(), "storefront/s1/brand-2.jpg")));
    });
  }
);
});
