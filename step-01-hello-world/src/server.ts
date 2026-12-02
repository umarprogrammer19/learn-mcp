import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The factory. The handler calls it for every request, so each request gets its
// own server. Never move the McpServer outside this function.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for a person. Use it when the user asks to greet or say hello to someone by name.",
      // strictObject rejects unknown arguments. A plain object would drop them
      // silently, so a typo would look like success.
      inputSchema: z.strictObject({
        // trim() runs before min(), so a name made only of spaces is rejected.
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("Name of the person to greet, for example 'Ayesha'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Have a wonderful day.`;

      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        "Get the current date and time, in UTC by default or in a given IANA time zone. Returns both the UTC time and the local time with its UTC offset.",
      // Strict here matters most: a misspelled "timeZone" would otherwise be
      // ignored and the caller would get UTC.
      inputSchema: z.strictObject({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .default("UTC")
          .describe(
            "IANA time zone name, such as 'Asia/Karachi' or 'Europe/London'. Use the full name, not an abbreviation like 'PKT' or an offset like '+05:00'. Defaults to UTC.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The time zone used for localTime."),
        utcTime: z.string().describe("Current time in UTC (ISO 8601)."),
        localTime: z
          .string()
          .describe("Current time in that zone (ISO 8601 with UTC offset)."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const now = new Date();
      const localTime = formatLocalTime(now, timezone);

      if (localTime === null) {
        // Returned, not thrown, with advice: the model can read it, correct the
        // time zone and call the tool again.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${timezone}". Use an IANA name such as "Asia/Karachi", "Europe/London" or "America/New_York", or leave timezone out to get UTC.`,
            },
          ],
        };
      }

      const result = { timezone, utcTime: now.toISOString(), localTime };

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${timezone}: ${localTime} (UTC: ${result.utcTime})`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  return server;
}

// Formats a moment as local time with its offset, for example
// "2026-12-01T21:30:00+05:00". Returns null for a time zone we don't accept.
function formatLocalTime(date: Date, timeZone: string): string | null {
  // Intl also accepts bare offsets such as "+05:00", which aren't IANA names.
  if (/^[+-]/.test(timeZone)) {
    return null;
  }

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
  } catch (error) {
    // Intl throws a RangeError for a time zone it doesn't know.
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }

  const parts = formatter.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((item) => item.type === type)?.value ?? "";

  // "GMT+05:00" becomes "+05:00". A plain "GMT" (a zero offset) becomes "+00:00".
  const offset = part("timeZoneName").replace("GMT", "") || "+00:00";

  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}:${part("second")}${offset}`;
}
