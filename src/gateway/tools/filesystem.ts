import { randomBytes } from "node:crypto";
import { z } from "zod";
import { previewLinkInputFields, textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerFilesystemTools(ctx: ToolRegistrationContext): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations,
    tryCreatePreviewLink
  } = ctx;

  server.registerTool(
    "list_directory",
    securedToolConfig(
      {
        title: "List directory",
        description: "List files and directories on a connected computer (deterministic sort, optional pattern/limit/offset).",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1),
          pattern: z.string().optional(),
          limit: z.number().int().min(1).max(2000).optional(),
          offset: z.number().int().min(0).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, path, pattern, limit, offset }) =>
      textResult(await hub.request(deviceId, "fs.list", { path, pattern, limit, offset }))
  );

  server.registerTool(
    "read_text_file",
    securedToolConfig(
      {
        title: "Read UTF-8 text file",
        description:
          "Read a complete UTF-8 text file (default max 2 MB, configurable up to 8 MB via maxBytes). The result includes SHA-256 for safe compare-and-write updates.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1),
          maxBytes: z.number().int().min(1024).max(8 * 1024 * 1024).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, path, maxBytes }) =>
      textResult(await hub.request(deviceId, "fs.read", { path, maxBytes }))
  );

  server.registerTool(
    "read_text_range",
    securedToolConfig(
      {
        title: "Read UTF-8 text range",
        description:
          "Read a bounded line range from a UTF-8 file (streamed up to 16 MB). Returns totalLines, linesReturned, complete and SHA-256. Pass allowLossyUtf8=true for read-only inspection of mixed-encoding logs.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1),
          startLine: z.number().int().min(1).optional(),
          maxLines: z.number().int().min(1).max(500).optional(),
          allowLossyUtf8: z.boolean().optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, path, startLine, maxLines, allowLossyUtf8 }) =>
      textResult(
        await hub.request(deviceId, "fs.read_range", {
          path,
          startLine,
          maxLines,
          allowLossyUtf8
        })
      )
  );

  server.registerTool(
    "read_multiple_files",
    securedToolConfig(
      {
        title: "Read multiple UTF-8 text files",
        description:
          "Read multiple UTF-8 text files in a single call on a connected computer, returning per-file contents, SHA-256 hashes, or per-file errors within bounded byte limits.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          paths: z.array(z.string().min(1)).min(1).max(20),
          maxBytesPerFile: z.number().int().min(1024).max(262144).optional(),
          maxTotalBytes: z.number().int().min(4096).max(524288).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, paths, maxBytesPerFile, maxTotalBytes }) =>
      textResult(
        await hub.request(deviceId, "fs.read_multiple", {
          paths,
          maxBytesPerFile,
          maxTotalBytes
        })
      )
  );

  server.registerTool(
    "get_file_info",
    securedToolConfig(
      {
        title: "Get file or directory info",
        description:
          "Inspect metadata (type, size, timestamps, permissions, and existence) for a file or directory on a connected computer without reading its contents.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1)
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, path }) =>
      textResult(await hub.request(deviceId, "fs.stat", { path }))
  );

  server.registerTool(
    "get_project_context",
    securedToolConfig(
      {
        title: "Discover project rules and skills",
        description:
          "Dynamically resolve the project root from any file or directory path, read AGENTS.md policies (with fallback metadata), detect project types, and index available SKILL.md files for progressive disclosure.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1),
          maxPolicyBytes: z.number().int().min(1024).max(131072).optional(),
          includeNestedPolicies: z.boolean().optional(),
          maxSkills: z.number().int().min(1).max(200).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, path, maxPolicyBytes, includeNestedPolicies, maxSkills }) =>
      textResult(
        await hub.request(deviceId, "project.context", {
          path,
          maxPolicyBytes,
          includeNestedPolicies,
          maxSkills
        })
      )
  );

  server.registerTool(
    "search_files",
    securedToolConfig(
      {
        title: "Search files",
        description:
          "Fast text or regex search across files in a directory on a connected computer. Automatically skips common build and cache directories.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          query: z.string().min(1),
          path: z.string().optional(),
          pattern: z.string().optional(),
          isRegex: z.boolean().optional(),
          caseSensitive: z.boolean().optional(),
          maxResults: z.number().int().min(1).max(200).optional(),
          includeHidden: z.boolean().optional(),
          timeoutMs: z.number().int().min(500).max(60000).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, query, path, pattern, isRegex, caseSensitive, maxResults, includeHidden, timeoutMs }) =>
      textResult(
        await hub.request(
          deviceId,
          "fs.search",
          {
            query,
            path,
            pattern,
            isRegex,
            caseSensitive,
            maxResults,
            includeHidden,
            timeoutMs
          },
          Math.min(120_000, Math.max(30_000, (timeoutMs ?? 15_000) + 15_000))
        )
      )
  );

  server.registerTool(
    "read_image_file",
    securedToolConfig(
      {
        title: "Read image file",
        description:
          "Read an image file (.png, .jpg, .webp, .svg, .gif) from a connected computer and return standard MCP image content.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1),
          ...previewLinkInputFields
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, path, previewTtlSeconds, oneTimeView, previewMaxViews }) => {
      const res = (await hub.request(deviceId, "fs.read_image", { path })) as {
        base64?: string;
        mimeType?: string;
        bytes?: number;
        width?: number;
        height?: number;
      };
      if (
        typeof res?.base64 !== "string" ||
        res.base64.length === 0 ||
        typeof res?.mimeType !== "string" ||
        res.mimeType.length === 0
      ) {
        throw new Error(`Invalid image response for "${path}" (missing base64 or mimeType).`);
      }
      const preview = await tryCreatePreviewLink(
        res.base64,
        res.mimeType,
        path.split(/[\\/]/).pop(),
        { previewTtlSeconds, oneTimeView, previewMaxViews }
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                path,
                mimeType: res.mimeType,
                bytes: res.bytes,
                width: res.width,
                height: res.height,
                ...preview
              },
              null,
              2
            )
          },
          {
            type: "image" as const,
            data: res.base64,
            mimeType: res.mimeType
          }
        ]
      };
    }
  );

  server.registerTool(
    "capture_screenshot",
    securedToolConfig(
      {
        title: "Capture screenshot",
        description:
          "Capture a screenshot of the connected computer's screen and return standard MCP image content plus desktopGeometry for coordinate mapping. Supports optional maxEdge downscaling (e.g. 1568 for vision models) and JPEG format.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          screenMode: z.enum(["primary", "virtual"]).optional(),
          maxEdge: z.number().int().min(0).max(8192).optional(),
          format: z.enum(["png", "jpeg"]).optional(),
          quality: z.number().int().min(1).max(100).optional(),
          ...previewLinkInputFields
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, screenMode, maxEdge, format, quality, previewTtlSeconds, oneTimeView, previewMaxViews }) => {
      const res = (await hub.request(deviceId, "desktop.screenshot", {
        screenMode,
        maxEdge,
        format,
        quality
      })) as {
        base64: string;
        mimeType: string;
        bytes: number;
        width?: number;
        height?: number;
        capturedAt: number;
        desktopGeometry?: unknown;
        desktopName?: string;
        secureDesktop?: boolean;
        viaBootAgentBridge?: boolean;
      };
      const previewFilename = res.mimeType === "image/jpeg" ? "screenshot.jpg" : "screenshot.png";
      const preview = await tryCreatePreviewLink(
        res.base64,
        res.mimeType,
        previewFilename,
        { previewTtlSeconds, oneTimeView, previewMaxViews }
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                screenMode: screenMode || "primary",
                mimeType: res.mimeType,
                bytes: res.bytes,
                width: res.width,
                height: res.height,
                capturedAt: res.capturedAt,
                ...(res.desktopGeometry ? { desktopGeometry: res.desktopGeometry } : {}),
                ...(res.desktopName ? { desktopName: res.desktopName } : {}),
                ...(typeof res.secureDesktop === "boolean" ? { secureDesktop: res.secureDesktop } : {}),
                ...(res.viaBootAgentBridge ? { viaBootAgentBridge: true } : {}),
                ...preview
              },
              null,
              2
            )
          },
          {
            type: "image" as const,
            data: res.base64,
            mimeType: res.mimeType
          }
        ]
      };
    }
  );

  server.registerTool(
    "patch_text_file",
    securedToolConfig(
      {
        title: "Patch UTF-8 text file safely",
        description:
          "Apply text replacements to a UTF-8 file using expectedSha256. Supports optional fuzzyMatch (line-trimmed / Unicode-quote fallback) and post-edit syntax lint.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1),
          expectedSha256: z.string().length(64),
          fuzzyMatch: z.boolean().optional(),
          lint: z.boolean().optional(),
          replacements: z
            .array(
              z.object({
                oldText: z.string().min(1),
                newText: z.string(),
                expectedOccurrences: z.number().int().min(1).optional()
              })
            )
            .min(1)
            .max(200)
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, path, expectedSha256, fuzzyMatch, lint, replacements }) =>
      textResult(
        await hub.request(deviceId, "fs.patch", {
          path,
          expectedSha256,
          fuzzyMatch,
          lint,
          replacements
        })
      )
  );

  server.registerTool(
    "write_text_file",
    securedToolConfig(
      {
        title: "Safely write UTF-8 text file",
        description:
          "Create or overwrite a UTF-8 text file (existing files require expectedSha256). Supports optional post-write syntax lint.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1),
          content: z.string().max(16 * 1024 * 1024),
          expectedSha256: z.string().length(64).optional(),
          lint: z.boolean().optional()
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, path, content, expectedSha256, lint }) =>
      textResult(
        await hub.request(deviceId, "fs.write", {
          path,
          content,
          expectedSha256,
          lint
        })
      )
  );

  server.registerTool(
    "write_binary_file",
    securedToolConfig(
      {
        title: "Write binary file from base64 or URL",
        description:
          "Write a binary file on a connected computer from contentBase64 or streaming sourceUrl (mutually exclusive), with atomic write, SHA-256 verification, and optional temp TTL.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1).optional(),
          filename: z.string().min(1).max(120).optional(),
          contentBase64: z.string().max(Math.ceil((100 * 1024 * 1024 * 4) / 3) + 64).optional(),
          sourceUrl: z.string().min(1).max(4096).optional(),
          temp: z.boolean().optional(),
          ttlMinutes: z.number().int().min(1).max(1440).optional(),
          append: z.boolean().optional(),
          overwrite: z.boolean().optional(),
          expectedSha256: z.string().length(64).optional(),
          maxBytes: z.number().int().min(1).max(100 * 1024 * 1024).optional(),
          timeoutMs: z.number().int().min(1000).max(300000).optional()
        })
      },
      destructiveAnnotations
    ),
    async ({
      deviceId,
      path,
      filename,
      contentBase64,
      sourceUrl,
      temp,
      ttlMinutes,
      append,
      overwrite,
      expectedSha256,
      maxBytes,
      timeoutMs
    }) => {
      if (contentBase64 !== undefined && sourceUrl !== undefined) {
        throw new Error("Provide either contentBase64 or sourceUrl, not both");
      }
      if (contentBase64 === undefined && sourceUrl === undefined) {
        throw new Error("Either contentBase64 or sourceUrl is required");
      }
      const requestTimeoutMs = sourceUrl !== undefined
        ? Math.min(310_000, Math.max(30_000, (timeoutMs ?? 120_000) + 10_000))
        : undefined;
      return textResult(
        await hub.request(
          deviceId,
          "fs.write_binary",
          {
            path,
            filename,
            contentBase64,
            sourceUrl,
            temp,
            ttlMinutes,
            append,
            overwrite,
            expectedSha256,
            maxBytes,
            timeoutMs
          },
          requestTimeoutMs
        )
      );
    }
  );

  server.registerTool(
    "list_file_backups",
    securedToolConfig(
      {
        title: "List automatic file backups",
        description:
          "List recent automatic pre-edit backups captured on a connected computer before write_text_file, patch_text_file, or transfer_file overwrites.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(100).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, path, limit }) =>
      textResult(
        await hub.request(deviceId, "fs.list_backups", {
          path,
          limit
        })
      )
  );

  server.registerTool(
    "restore_file_backup",
    securedToolConfig(
      {
        title: "Restore a file from automatic backup",
        description:
          "Restore a file on a connected computer from an automatic backup by backupId, verifying SHA-256 integrity and saving a pre-restore safety backup.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          backupId: z.string().min(1).max(80),
          targetPath: z.string().min(1).optional()
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, backupId, targetPath }) =>
      textResult(
        await hub.request(deviceId, "fs.restore_backup", {
          backupId,
          targetPath
        })
      )
  );

  server.registerTool(
    "transfer_file",
    securedToolConfig(
      {
        title: "Transfer a file between connected computers",
        description:
          "Transfer any regular file (binary, image, archive, or text up to 100 MB) directly between two connected computers in 512 KB chunks with end-to-end SHA-256 verification and atomic write, without loading file contents into chat context.",
        inputSchema: z.object({
          sourceDeviceId: z.string().min(1),
          sourcePath: z.string().min(1),
          targetDeviceId: z.string().min(1),
          targetPath: z.string().min(1),
          overwrite: z.boolean().optional()
        })
      },
      destructiveAnnotations
    ),
    async ({ sourceDeviceId, sourcePath, targetDeviceId, targetPath, overwrite }, extra) => {
      const abortSignal =
        extra?.mcpReq?.signal ?? (extra as { signal?: AbortSignal } | undefined)?.signal;
      const tempId = randomBytes(12).toString("hex");
      const maxTransferBytes = 100 * 1024 * 1024;
      const maxChunks = 256;
      let offset = 0;
      let totalBytes = 0;
      let cumulativeBytes = 0;
      let fileSha256 = "";
      let chunksTransferred = 0;
      type ChunkWriteResult = {
        path?: string;
        bytes?: number;
        sha256?: string;
        backupId?: string;
      };
      let finalWrite: ChunkWriteResult | null = null;
      let writeAttempted = false;

      type ChunkReadResult = {
        bytesRead: number;
        nextOffset: number;
        totalBytes: number;
        eof: boolean;
        dataBase64: string;
        fileSha256?: string;
      };
      const requestChunk = (chunkOffset: number): Promise<ChunkReadResult> =>
        hub.request(
          sourceDeviceId,
          "fs.read_chunk",
          { path: sourcePath, offset: chunkOffset, length: 512 * 1024 },
          60_000
        ) as Promise<ChunkReadResult>;
      let prefetchedRead: Promise<ChunkReadResult> | null = null;

      try {
        while (true) {
          if (abortSignal?.aborted) {
            throw new Error("transfer_file cancelled by client");
          }
          const readRes = prefetchedRead ? await prefetchedRead : await requestChunk(offset);
          prefetchedRead = null;

          if (offset === 0) {
            totalBytes = readRes.totalBytes;
            fileSha256 = readRes.fileSha256 || "";
            if (typeof totalBytes === "number" && totalBytes > maxTransferBytes) {
              throw new Error(`Transfer exceeds 100 MB limit (${totalBytes} bytes) for "${sourcePath}"`);
            }
          }

          const chunkBytes =
            typeof readRes.bytesRead === "number" && Number.isFinite(readRes.bytesRead) && readRes.bytesRead >= 0
              ? readRes.bytesRead
              : Buffer.byteLength(readRes.dataBase64 || "", "base64");
          cumulativeBytes += chunkBytes;
          if (cumulativeBytes > maxTransferBytes) {
            throw new Error(`Transfer cumulative bytes exceeded 100 MB limit (${cumulativeBytes} bytes) for "${sourcePath}"`);
          }

          if (abortSignal?.aborted) {
            throw new Error("transfer_file cancelled by client");
          }

          let nextOffset = 0;
          if (!readRes.eof) {
            if (typeof readRes.nextOffset !== "number" || !Number.isFinite(readRes.nextOffset) || readRes.nextOffset <= offset) {
              throw new Error(`Invalid chunk progress while transferring "${sourcePath}" (nextOffset=${readRes.nextOffset}, offset=${offset})`);
            }
            if (chunksTransferred + 1 >= maxChunks) {
              throw new Error(`Transfer exceeded maximum chunk count (${maxChunks}) for "${sourcePath}"`);
            }
            nextOffset = readRes.nextOffset;
            // Start pipelining read-ahead of chunk N+1 once chunk 0 has validated the target.
            if (offset > 0) {
              prefetchedRead = requestChunk(nextOffset);
              prefetchedRead.catch(() => undefined);
            }
          }

          writeAttempted = true;
          const writeRes = await hub.request(
            targetDeviceId,
            "fs.write_chunk",
            {
              path: targetPath,
              tempId,
              offset,
              totalBytes,
              dataBase64: readRes.dataBase64,
              overwrite: Boolean(overwrite),
              expectedFileSha256: fileSha256 || undefined,
              finalize: readRes.eof
            },
            60_000
          );

          chunksTransferred += 1;
          if (readRes.eof) {
            finalWrite = (writeRes && typeof writeRes === "object" ? (writeRes as ChunkWriteResult) : null);
            break;
          }
          offset = nextOffset;
        }
      } catch (err) {
        if (prefetchedRead) {
          prefetchedRead.catch(() => undefined);
          prefetchedRead = null;
        }
        if (writeAttempted) {
          await hub
            .request(targetDeviceId, "fs.write_chunk", { path: targetPath, tempId, abort: true }, 10_000)
            .catch(() => undefined);
        }
        throw err;
      }

      return textResult({
        ok: true,
        sourceDeviceId,
        sourcePath,
        targetDeviceId,
        targetPath: finalWrite?.path || targetPath,
        bytes: finalWrite?.bytes ?? totalBytes,
        sha256: finalWrite?.sha256 || fileSha256,
        chunksTransferred,
        ...(finalWrite?.backupId ? { targetBackupId: finalWrite.backupId } : {})
      });
    }
  );

  server.registerTool(
    "create_directory",
    securedToolConfig(
      {
        title: "Create directory",
        description:
          "Create a directory on a connected computer, optionally creating parent directories recursively.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          path: z.string().min(1),
          recursive: z.boolean().optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, path, recursive }) =>
      textResult(
        await hub.request(deviceId, "fs.mkdir", {
          path,
          recursive
        })
      )
  );

  server.registerTool(
    "move_file",
    securedToolConfig(
      {
        title: "Move or rename a file or directory",
        description:
          "Move or rename a file or directory on a connected computer, with optional overwrite control.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          sourcePath: z.string().min(1),
          destinationPath: z.string().min(1),
          overwrite: z.boolean().optional()
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, sourcePath, destinationPath, overwrite }) =>
      textResult(
        await hub.request(deviceId, "fs.move", {
          sourcePath,
          destinationPath,
          overwrite
        })
      )
  );
}
