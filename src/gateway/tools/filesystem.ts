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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("Directory path to list on the target computer."),
          pattern: z.string().optional().describe("Optional glob or substring filter on entry names."),
          limit: z.number().int().min(1).max(2000).optional().describe("Maximum number of directory entries to return (1-2000)."),
          offset: z.number().int().min(0).optional().describe("Zero-based pagination offset into sorted entries.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("Path to the UTF-8 text file to read."),
          maxBytes: z.number().int().min(1024).max(8 * 1024 * 1024).optional().describe("Maximum file size in bytes (1024-8388608, default 2097152).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("Path to the UTF-8 text file to read."),
          startLine: z.number().int().min(1).optional().describe("1-based starting line number (default 1)."),
          maxLines: z.number().int().min(1).max(500).optional().describe("Maximum number of lines to return (1-500)."),
          allowLossyUtf8: z.boolean().optional().describe("If true, replace invalid UTF-8 bytes with U+FFFD for read-only log inspection.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          paths: z.array(z.string().min(1)).min(1).max(20).describe("List of 1-20 file paths to read in one round-trip."),
          maxBytesPerFile: z.number().int().min(1024).max(262144).optional().describe("Per-file byte limit (1024-262144)."),
          maxTotalBytes: z.number().int().min(4096).max(524288).optional().describe("Combined byte budget across all files (4096-524288).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("File or directory path to inspect.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("Any file or directory path inside the project."),
          maxPolicyBytes: z.number().int().min(1024).max(131072).optional().describe("Maximum AGENTS.md policy bytes to return (1024-131072)."),
          includeNestedPolicies: z.boolean().optional().describe("If true, include nested subdirectory AGENTS.md files along the path."),
          maxSkills: z.number().int().min(1).max(200).optional().describe("Maximum number of SKILL.md entries to index (1-200).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          query: z.string().min(1).describe("Literal substring or regex pattern to search for."),
          path: z.string().optional().describe("Root directory to search (defaults to device home/cwd)."),
          pattern: z.string().optional().describe("Optional filename glob filter (e.g. '*.ts')."),
          isRegex: z.boolean().optional().describe("If true, interpret query as a regular expression (default false)."),
          caseSensitive: z.boolean().optional().describe("If true, match exact character casing (default false)."),
          maxResults: z.number().int().min(1).max(200).optional().describe("Maximum matching lines to return (1-200)."),
          includeHidden: z.boolean().optional().describe("If true, include dotfiles and hidden directories."),
          timeoutMs: z.number().int().min(500).max(60000).optional().describe("Search timeout in milliseconds (500-60000, default 15000).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("Path to the image file (.png, .jpg, .webp, .svg, .gif)."),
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          screenMode: z.enum(["primary", "virtual"]).optional().describe("Capture 'primary' monitor (default) or full 'virtual' multi-monitor desktop."),
          maxEdge: z.number().int().min(0).max(8192).optional().describe("Optional max pixel dimension for downscaling (0-8192, e.g. 1568)."),
          format: z.enum(["png", "jpeg"]).optional().describe("Output image format ('png' or 'jpeg')."),
          quality: z.number().int().min(1).max(100).optional().describe("JPEG compression quality (1-100; ignored for PNG)."),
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
    "wait_for_screen_change",
    securedToolConfig(
      {
        title: "Wait for screen change",
        description:
          "Wait for the screen to visually change using the persistent native capture ring buffer (DXGI on Windows, ScreenCaptureKit on macOS) and optionally return the updated JPEG frame plus dirtyBox/change metrics.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          sinceSeq: z.number().int().min(0).optional().describe("Wait for a frame with seq > sinceSeq (default 0 returns the first captured frame immediately)."),
          timeoutMs: z.number().int().min(50).max(30000).optional().describe("Maximum time to wait for a visual change in milliseconds (50-30000, default 2000)."),
          minChangeRatio: z.number().min(0).max(1).optional().describe("Minimum tile change ratio (0.0-1.0) required to trigger (default 0.0015)."),
          includeImage: z.boolean().optional().describe("If true (default), return standard MCP image content when changed."),
          displayIndex: z.number().int().min(0).max(16).optional().describe("Optional display index (defaults to primary display)."),
          maxHeight: z.number().int().min(0).max(4320).optional().describe("Optional max height in pixels for downscaling (0 keeps native resolution; default 900)."),
          jpegQuality: z.number().int().min(20).max(98).optional().describe("JPEG quality (20-98, default 80)."),
          ...previewLinkInputFields
        })
      },
      readOnlyAnnotations
    ),
    async ({
      deviceId,
      sinceSeq,
      timeoutMs,
      minChangeRatio,
      includeImage,
      displayIndex,
      maxHeight,
      jpegQuality,
      previewTtlSeconds,
      oneTimeView,
      previewMaxViews
    }) => {
      const requestTimeoutMs = Math.max(15_000, (timeoutMs ?? 2_000) + 10_000);
      const res = (await hub.request(
        deviceId,
        "desktop.wait_for_screen_change",
        {
          sinceSeq,
          timeoutMs,
          minChangeRatio,
          includeImage,
          displayIndex,
          maxHeight,
          jpegQuality
        },
        requestTimeoutMs
      )) as {
        changed: boolean;
        seq: number;
        timedOut?: boolean;
        waiting?: boolean;
        capturedAtMs?: number;
        displayIndex?: number;
        width?: number;
        height?: number;
        originalWidth?: number;
        originalHeight?: number;
        hash64?: string;
        changedTiles?: number;
        changedRatio?: number;
        dirtyRectCount?: number;
        dirtyBox?: { x: number; y: number; w: number; h: number } | null;
        jpegBytes?: number;
        mimeType?: string;
        imageBase64?: string;
      };

      const { imageBase64, ...meta } = res;
      if (typeof imageBase64 === "string" && imageBase64.length > 0) {
        const mimeType = res.mimeType || "image/jpeg";
        const preview = await tryCreatePreviewLink(
          imageBase64,
          mimeType,
          "screen-change.jpg",
          { previewTtlSeconds, oneTimeView, previewMaxViews }
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ ...meta, ...preview }, null, 2)
            },
            {
              type: "image" as const,
              data: imageBase64,
              mimeType
            }
          ]
        };
      }

      return textResult(meta);
    }
  );

  server.registerTool(
    "crop_screen",
    securedToolConfig(
      {
        title: "Crop region from latest screen frame",
        description:
          "Crop a normalized region (0..1000 coordinates) directly from the latest full-resolution raw frame in the native capture ring buffer without re-capturing the screen, returning high-detail JPEG MCP image content.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          x: z.number().int().min(0).max(999).describe("Left edge in normalized 0..1000 screen coordinates."),
          y: z.number().int().min(0).max(999).describe("Top edge in normalized 0..1000 screen coordinates."),
          w: z.number().int().min(1).max(1000).describe("Width in normalized 0..1000 screen coordinates."),
          h: z.number().int().min(1).max(1000).describe("Height in normalized 0..1000 screen coordinates."),
          jpegQuality: z.number().int().min(20).max(98).optional().describe("JPEG quality (20-98, default 85)."),
          displayIndex: z.number().int().min(0).max(16).optional().describe("Optional display index (defaults to active/primary display)."),
          ...previewLinkInputFields
        })
      },
      readOnlyAnnotations
    ),
    async ({
      deviceId,
      x,
      y,
      w,
      h,
      jpegQuality,
      displayIndex,
      previewTtlSeconds,
      oneTimeView,
      previewMaxViews
    }) => {
      const res = (await hub.request(deviceId, "desktop.crop_screen", {
        x,
        y,
        w,
        h,
        jpegQuality,
        displayIndex
      })) as {
        seq: number;
        width: number;
        height: number;
        jpegBytes: number;
        mimeType: string;
        imageBase64: string;
      };
      if (typeof res?.imageBase64 !== "string" || res.imageBase64.length === 0) {
        throw new Error("Invalid crop_screen response (missing imageBase64).");
      }
      const mimeType = res.mimeType || "image/jpeg";
      const preview = await tryCreatePreviewLink(
        res.imageBase64,
        mimeType,
        "screen-crop.jpg",
        { previewTtlSeconds, oneTimeView, previewMaxViews }
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                seq: res.seq,
                rect: { x, y, w, h },
                width: res.width,
                height: res.height,
                jpegBytes: res.jpegBytes,
                mimeType,
                ...preview
              },
              null,
              2
            )
          },
          {
            type: "image" as const,
            data: res.imageBase64,
            mimeType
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("Path to the existing UTF-8 text file to patch."),
          expectedSha256: z.string().length(64).describe("64-char hex SHA-256 hash from the latest read to prevent stale overwrites."),
          fuzzyMatch: z.boolean().optional().describe("If true, allow line-trimmed and smart-quote fallback matching."),
          lint: z.boolean().optional().describe("If true, run post-edit syntax validation on supported file types."),
          replacements: z
            .array(
              z.object({
                oldText: z.string().min(1).describe("Exact substring to locate and replace."),
                newText: z.string().describe("Replacement text (may be empty to delete oldText)."),
                expectedOccurrences: z.number().int().min(1).optional().describe("Expected match count (default 1); fails if actual count differs.")
              })
            )
            .min(1)
            .max(200)
            .describe("Ordered list of 1-200 text replacements to apply atomically.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("Destination path for the UTF-8 text file."),
          content: z.string().max(16 * 1024 * 1024).describe("Full UTF-8 text content to write (max 16 MiB)."),
          expectedSha256: z.string().length(64).optional().describe("64-char hex SHA-256 required when overwriting an existing file."),
          lint: z.boolean().optional().describe("If true, run post-write syntax validation on supported file types.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).optional().describe("Destination file path (required unless temp=true)."),
          filename: z.string().min(1).max(120).optional().describe("Optional filename when temp=true (max 120 chars)."),
          contentBase64: z.string().max(Math.ceil((100 * 1024 * 1024 * 4) / 3) + 64).optional().describe("Base64-encoded binary payload (mutually exclusive with sourceUrl; max 100 MiB decoded)."),
          sourceUrl: z.string().min(1).max(4096).optional().describe("HTTP/HTTPS URL to stream directly to disk (mutually exclusive with contentBase64)."),
          temp: z.boolean().optional().describe("If true, write into the managed temp directory with automatic TTL cleanup."),
          ttlMinutes: z.number().int().min(1).max(1440).optional().describe("Auto-cleanup TTL in minutes when temp=true (1-1440)."),
          append: z.boolean().optional().describe("If true, append bytes to an existing file instead of replacing it."),
          overwrite: z.boolean().optional().describe("If true, allow overwriting an existing file."),
          expectedSha256: z.string().length(64).optional().describe("Optional 64-char hex SHA-256 to verify written bytes against."),
          maxBytes: z.number().int().min(1).max(100 * 1024 * 1024).optional().describe("Maximum allowed payload size in bytes (1-104857600)."),
          timeoutMs: z.number().int().min(1000).max(300000).optional().describe("Download timeout in milliseconds when using sourceUrl (1000-300000, default 120000).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).optional().describe("Optional file path filter to show backups for one file."),
          limit: z.number().int().min(1).max(100).optional().describe("Maximum backup records to return (1-100).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          backupId: z.string().min(1).max(80).describe("Backup ID returned by list_file_backups or a prior edit (max 80 chars)."),
          targetPath: z.string().min(1).optional().describe("Optional alternate destination path; defaults to the original file path.")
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
          sourceDeviceId: z.string().min(1).describe("Source computer deviceId to read the file from."),
          sourcePath: z.string().min(1).describe("File path on the source computer (max 100 MiB)."),
          targetDeviceId: z.string().min(1).describe("Destination computer deviceId to write the file to."),
          targetPath: z.string().min(1).describe("Destination file path on the target computer."),
          overwrite: z.boolean().optional().describe("If true, overwrite an existing target file (default false).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          path: z.string().min(1).describe("Directory path to create."),
          recursive: z.boolean().optional().describe("If true, create missing parent directories automatically.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          sourcePath: z.string().min(1).describe("Existing file or directory path to move/rename."),
          destinationPath: z.string().min(1).describe("New destination file or directory path."),
          overwrite: z.boolean().optional().describe("If true, replace an existing file at destinationPath.")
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
