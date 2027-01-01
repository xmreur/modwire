import { describe, expect, test } from "bun:test";
import {
  App,
  Body,
  BodyLimit,
  Controller,
  createJsonSchemaValidator,
  Module,
  Post,
  UploadedFile,
  UploadedFiles,
} from "../../src/index.ts";
import { matchesMimeType } from "../../src/http/upload.ts";

function makeMultipartRequest(
  path: string,
  form: FormData,
): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    body: form,
  });
}

describe("matchesMimeType()", () => {
  test("matches exact types, wildcards, and strips parameters case-insensitively", () => {
    expect(matchesMimeType("image/png", ["image/png"])).toBe(true);
    expect(matchesMimeType("IMAGE/PNG; charset=utf-8", ["image/png"])).toBe(true);
    expect(matchesMimeType("image/webp", ["image/*"])).toBe(true);
    expect(matchesMimeType("application/pdf", ["image/*"])).toBe(false);
    expect(matchesMimeType("application/octet-stream", ["*/*"])).toBe(true);
    expect(matchesMimeType("", ["image/*"])).toBe(false);
  });
});

describe("File Upload Decorators (@UploadedFile / @UploadedFiles)", () => {
  test("extracts a single file with default and named fields", async () => {
    @Controller("/uploads")
    class UploadController {
      @Post("/default")
      async uploadDefault(@UploadedFile() file: File) {
        return {
          name: file.name,
          type: file.type,
          size: file.size,
          content: await file.text(),
        };
      }

      @Post("/avatar")
      async uploadAvatar(@UploadedFile("avatar") avatar: File) {
        return {
          name: avatar.name,
          type: avatar.type,
          size: avatar.size,
          content: await avatar.text(),
        };
      }
    }

    @Module({ controllers: [UploadController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });

    const form1 = new FormData();
    form1.append("file", new File(["hello world"], "hello.txt", { type: "text/plain" }));
    const res1 = await app.fetch(makeMultipartRequest("/uploads/default", form1));
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      name: string;
      type: string;
      size: number;
      content: string;
    };
    expect(body1.name).toBe("hello.txt");
    expect(body1.type.startsWith("text/plain")).toBe(true);
    expect(body1.size).toBe(11);
    expect(body1.content).toBe("hello world");

    const form2 = new FormData();
    form2.append("avatar", new File(["PNGDATA"], "me.png", { type: "image/png" }));
    const res2 = await app.fetch(makeMultipartRequest("/uploads/avatar", form2));
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({
      name: "me.png",
      type: "image/png",
      size: 7,
      content: "PNGDATA",
    });
  });

  test("enforces required files, handles optional uploads and empty browser inputs", async () => {
    @Controller("/uploads")
    class UploadController {
      @Post("/required")
      uploadRequired(@UploadedFile("doc") doc: File) {
        return { name: doc.name, size: doc.size };
      }

      @Post("/optional")
      uploadOptional(@UploadedFile("doc", { required: false }) doc?: File) {
        return { hasFile: doc !== undefined, name: doc?.name ?? null };
      }
    }

    @Module({ controllers: [UploadController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });

    // Missing required file -> 400 MISSING_FILE
    const emptyForm = new FormData();
    emptyForm.append("other", "value");
    const resMissing = await app.fetch(makeMultipartRequest("/uploads/required", emptyForm));
    expect(resMissing.status).toBe(400);
    expect((await resMissing.json() as { code: string }).code).toBe("MISSING_FILE");

    // Browser empty <input type="file"> (name === "", size === 0) treated as absent
    const browserEmptyForm = new FormData();
    browserEmptyForm.append("doc", new File([], ""));
    const resBrowserEmpty = await app.fetch(
      makeMultipartRequest("/uploads/optional", browserEmptyForm),
    );
    expect(resBrowserEmpty.status).toBe(200);
    expect(await resBrowserEmpty.json()).toEqual({ hasFile: false, name: null });

    // Legitimate 0-byte named file is preserved
    const zeroByteNamedForm = new FormData();
    zeroByteNamedForm.append("doc", new File([], "empty.txt", { type: "text/plain" }));
    const resZeroByte = await app.fetch(
      makeMultipartRequest("/uploads/required", zeroByteNamedForm),
    );
    expect(resZeroByte.status).toBe(200);
    expect(await resZeroByte.json()).toEqual({ name: "empty.txt", size: 0 });

    // Optional upload with no body / no Content-Type succeeds cleanly
    const resNoBody = await app.fetch(
      new Request("http://localhost/uploads/optional", { method: "POST" }),
    );
    expect(resNoBody.status).toBe(200);
    expect(await resNoBody.json()).toEqual({ hasFile: false, name: null });
  });

  test("enforces maxSize (413 FILE_TOO_LARGE) and auto-raises body ceiling above 1 MiB default", async () => {
    @Controller("/uploads")
    class UploadController {
      @Post("/small")
      uploadSmall(@UploadedFile("file", { maxSize: 16 }) file: File) {
        return { size: file.size };
      }

      @Post("/large")
      uploadLarge(
        @UploadedFile("file", { maxSize: 2 * 1024 * 1024 }) file: File,
      ) {
        return { size: file.size };
      }

      @Post("/capped")
      @BodyLimit(128)
      uploadCapped(
        @UploadedFile("file", { maxSize: 1024 * 1024 }) file: File,
      ) {
        return { size: file.size };
      }
    }

    @Module({ controllers: [UploadController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });

    // Exceeds per-file maxSize -> 413 FILE_TOO_LARGE
    const tooBigForm = new FormData();
    tooBigForm.append("file", new File(["x".repeat(32)], "big.txt", { type: "text/plain" }));
    const resTooBig = await app.fetch(makeMultipartRequest("/uploads/small", tooBigForm));
    expect(resTooBig.status).toBe(413);
    const bodyTooBig = (await resTooBig.json()) as {
      code: string;
      details: { field: string; size: number; maxSize: number };
    };
    expect(bodyTooBig.code).toBe("FILE_TOO_LARGE");
    expect(bodyTooBig.details.field).toBe("file");
    expect(bodyTooBig.details.size).toBe(32);
    expect(bodyTooBig.details.maxSize).toBe(16);

    // 1.5 MiB upload succeeds automatically without @BodyLimit() because maxSize is 2 MiB
    const largeBytes = new Uint8Array(1.5 * 1024 * 1024);
    const largeForm = new FormData();
    largeForm.append("file", new File([largeBytes], "video.bin", { type: "application/octet-stream" }));
    const resLarge = await app.fetch(makeMultipartRequest("/uploads/large", largeForm));
    expect(resLarge.status).toBe(200);
    expect(await resLarge.json()).toEqual({ size: largeBytes.byteLength });

    // Explicit @BodyLimit(128) still caps the overall request body
    const cappedForm = new FormData();
    cappedForm.append("file", new File(["x".repeat(512)], "cap.txt", { type: "text/plain" }));
    const resCapped = await app.fetch(makeMultipartRequest("/uploads/capped", cappedForm));
    expect(resCapped.status).toBe(413);
    expect((await resCapped.json() as { code: string }).code).toBe("PAYLOAD_TOO_LARGE");
  });

  test("enforces allowedMimeTypes (415 INVALID_FILE_TYPE) and rejects non-multipart / malformed multipart", async () => {
    @Controller("/uploads")
    class UploadController {
      @Post("/image")
      uploadImage(
        @UploadedFile("avatar", {
          allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"],
        })
        avatar: File,
      ) {
        return { name: avatar.name, type: avatar.type };
      }

      @Post("/any-image")
      uploadAnyImage(
        @UploadedFile({ field: "photo", allowedMimeTypes: ["image/*"] })
        photo: File,
      ) {
        return { name: photo.name, type: photo.type };
      }
    }

    @Module({ controllers: [UploadController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });

    // Allowed exact MIME
    const okForm = new FormData();
    okForm.append("avatar", new File(["png"], "a.png", { type: "image/png" }));
    const resOk = await app.fetch(makeMultipartRequest("/uploads/image", okForm));
    expect(resOk.status).toBe(200);

    // Allowed wildcard MIME
    const gifForm = new FormData();
    gifForm.append("photo", new File(["gif"], "a.gif", { type: "image/gif" }));
    const resGif = await app.fetch(makeMultipartRequest("/uploads/any-image", gifForm));
    expect(resGif.status).toBe(200);

    // Disallowed MIME -> 415 INVALID_FILE_TYPE
    const pdfForm = new FormData();
    pdfForm.append("avatar", new File(["%PDF"], "doc.pdf", { type: "application/pdf" }));
    const resBadMime = await app.fetch(makeMultipartRequest("/uploads/image", pdfForm));
    expect(resBadMime.status).toBe(415);
    const errBody = (await resBadMime.json()) as {
      code: string;
      details: { mimeType: string; allowedMimeTypes: string[] };
    };
    expect(errBody.code).toBe("INVALID_FILE_TYPE");
    expect(errBody.details.mimeType).toBe("application/pdf");
    expect(errBody.details.allowedMimeTypes).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
    ]);

    // Non-multipart JSON request -> 415 UNSUPPORTED_MEDIA_TYPE
    const resJson = await app.fetch(
      new Request("http://localhost/uploads/image", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ avatar: "not-a-file" }),
      }),
    );
    expect(resJson.status).toBe(415);
    expect((await resJson.json() as { code: string }).code).toBe(
      "UNSUPPORTED_MEDIA_TYPE",
    );

    // Malformed multipart boundary -> 400 INVALID_MULTIPART
    const resMalformed = await app.fetch(
      new Request("http://localhost/uploads/image", {
        method: "POST",
        headers: { "content-type": "multipart/form-data" }, // missing boundary
        body: "not valid multipart",
      }),
    );
    expect(resMalformed.status).toBe(400);
    expect((await resMalformed.json() as { code: string }).code).toBe(
      "INVALID_MULTIPART",
    );
  });

  test("extracts and validates multiple files with @UploadedFiles()", async () => {
    @Controller("/gallery")
    class GalleryController {
      @Post("/photos")
      uploadPhotos(
        @UploadedFiles("photos", {
          minCount: 2,
          maxCount: 3,
          maxSize: 100,
          maxTotalSize: 150,
          allowedMimeTypes: ["image/*"],
        })
        photos: File[],
      ) {
        return {
          count: photos.length,
          names: photos.map((f) => f.name),
        };
      }

      @Post("/any")
      uploadAny(@UploadedFiles({ required: false }) files: File[]) {
        return {
          count: files.length,
          names: files.map((f) => f.name),
        };
      }
    }

    @Module({ controllers: [GalleryController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });

    // Valid 2 files
    const validForm = new FormData();
    validForm.append("photos", new File(["a".repeat(50)], "1.png", { type: "image/png" }));
    validForm.append("photos", new File(["b".repeat(50)], "2.jpg", { type: "image/jpeg" }));
    const resValid = await app.fetch(makeMultipartRequest("/gallery/photos", validForm));
    expect(resValid.status).toBe(200);
    expect(await resValid.json()).toEqual({ count: 2, names: ["1.png", "2.jpg"] });

    // Too few files (1 < minCount 2) -> 400 TOO_FEW_FILES
    const fewForm = new FormData();
    fewForm.append("photos", new File(["a".repeat(10)], "1.png", { type: "image/png" }));
    const resFew = await app.fetch(makeMultipartRequest("/gallery/photos", fewForm));
    expect(resFew.status).toBe(400);
    expect((await resFew.json() as { code: string }).code).toBe("TOO_FEW_FILES");

    // Too many files (4 > maxCount 3) -> 400 TOO_MANY_FILES
    const manyForm = new FormData();
    for (let i = 1; i <= 4; i++) {
      manyForm.append("photos", new File(["a"], `${i}.png`, { type: "image/png" }));
    }
    const resMany = await app.fetch(makeMultipartRequest("/gallery/photos", manyForm));
    expect(resMany.status).toBe(400);
    expect((await resMany.json() as { code: string }).code).toBe("TOO_MANY_FILES");

    // Combined size exceeds maxTotalSize (90 + 90 = 180 > 150) -> 413 FILES_TOO_LARGE
    const totalBigForm = new FormData();
    totalBigForm.append("photos", new File(["a".repeat(90)], "1.png", { type: "image/png" }));
    totalBigForm.append("photos", new File(["b".repeat(90)], "2.png", { type: "image/png" }));
    const resTotalBig = await app.fetch(makeMultipartRequest("/gallery/photos", totalBigForm));
    expect(resTotalBig.status).toBe(413);
    expect((await resTotalBig.json() as { code: string }).code).toBe("FILES_TOO_LARGE");

    // Omitted field collects across all fields, and required: false allows 0 files
    const multiFieldForm = new FormData();
    multiFieldForm.append("front", new File(["f"], "front.png", { type: "image/png" }));
    multiFieldForm.append("back", new File(["b"], "back.png", { type: "image/png" }));
    const resAny = await app.fetch(makeMultipartRequest("/gallery/any", multiFieldForm));
    expect(resAny.status).toBe(200);
    expect(await resAny.json()).toEqual({ count: 2, names: ["front.png", "back.png"] });

    const emptyOptionalForm = new FormData();
    emptyOptionalForm.append("caption", "no files");
    const resEmptyOpt = await app.fetch(
      makeMultipartRequest("/gallery/any", emptyOptionalForm),
    );
    expect(resEmptyOpt.status).toBe(200);
    expect(await resEmptyOpt.json()).toEqual({ count: 0, names: [] });
  });

  test("combines multiple @UploadedFile() / @UploadedFiles() with companion @Body() text fields and preserves @Body()-only FormData", async () => {
    const MetaSchema = createJsonSchemaValidator<{ title: string; tag?: string }>({
      type: "object",
      properties: {
        title: { type: "string", minLength: 2 },
        tag: { type: "string" },
      },
      required: ["title"],
    });

    @Controller("/profile")
    class ProfileController {
      @Post("/update")
      update(
        @UploadedFile("avatar", { allowedMimeTypes: ["image/png"] }) avatar: File,
        @UploadedFiles("attachments", { required: false }) attachments: File[],
        @Body(MetaSchema) fields: { title: string; tag?: string },
      ) {
        return {
          avatar: avatar.name,
          attachments: attachments.map((f) => f.name),
          fields,
        };
      }

      @Post("/raw-form")
      rawForm(@Body() form: FormData) {
        return {
          isFormData: form instanceof FormData,
          note: form.get("note"),
        };
      }
    }

    @Module({ controllers: [ProfileController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });

    const form = new FormData();
    form.append("avatar", new File(["png"], "me.png", { type: "image/png" }));
    form.append("attachments", new File(["a"], "cv.pdf", { type: "application/pdf" }));
    form.append("title", "Senior Engineer");
    form.append("tag", "core");

    const res = await app.fetch(makeMultipartRequest("/profile/update", form));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      avatar: "me.png",
      attachments: ["cv.pdf"],
      fields: { title: "Senior Engineer", tag: "core" },
    });

    // Companion @Body(MetaSchema) validation failure -> 422
    const invalidFieldsForm = new FormData();
    invalidFieldsForm.append("avatar", new File(["png"], "me.png", { type: "image/png" }));
    invalidFieldsForm.append("title", "a"); // minLength: 2
    const resInvalid = await app.fetch(
      makeMultipartRequest("/profile/update", invalidFieldsForm),
    );
    expect(resInvalid.status).toBe(422);

    // @Body()-only multipart route still receives raw FormData
    const rawForm = new FormData();
    rawForm.append("note", "hello");
    const resRaw = await app.fetch(makeMultipartRequest("/profile/raw-form", rawForm));
    expect(resRaw.status).toBe(200);
    expect(await resRaw.json()).toEqual({ isFormData: true, note: "hello" });
  });
});
