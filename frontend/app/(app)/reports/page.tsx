// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
"use client";

import { useId, useRef, useState } from "react";
import {
  getOrgMonthlyReport, getOrgWeeklyReport,
  getUserMonthlyReport, getUserWeeklyReport,
  type ReportResult,
} from "@/lib/api";
import {
  Button, Card, CardContent, CardHeader, CardTitle, Label, TabPanel, Tabs,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui";
import DateOnlyInput from "@/components/DateOnlyInput";
import { RefreshCw } from "lucide-react";
import ErrorBanner from "@/components/ErrorBanner";
import { getErrorMessage } from "@/lib/page-utils";
import { formatCount } from "@/lib/utils";
import { defaultReportDays, formatLocalDateTime, formatUtcOffset, localDateRangeToUtc } from "@/lib/datetime";
import RoleGate from "@/components/RoleGate";

const TABS = [
  { id: "orgs-weekly", label: "Orgs Weekly" },
  { id: "orgs-monthly", label: "Orgs Monthly" },
  { id: "users-weekly", label: "Users Weekly" },
  { id: "users-monthly", label: "Users Monthly" },
];

const EMPTY: ReportResult = {
  range: { start: "", end: "" },
  items: [],
  totals: {
    allowed_count: 0, denied_count: 0, total_count: 0,
    request_bytes_total: 0, response_bytes_total: 0,
    response_header_bytes_total: 0, total_bytes_total: 0,
  },
};

function fmt(n: number | undefined): string {
  if (n === undefined || n === null) return "0";
  return formatCount(n);
}

function fmtBytes(n: number | undefined): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${units[i]}`;
}

function ReportTable({ report, nameKey, caption }: { report: ReportResult; nameKey: "organization_name" | "username"; caption: string }) {
  return (
    <div className="space-y-2">
      {report.range.start && (
        <p className="text-xs text-foreground/70">
          {formatLocalDateTime(report.range.start)} to {formatLocalDateTime(report.range.end)}{" "}
          ({formatUtcOffset(new Date(report.range.start))}, your local time)
        </p>
      )}
      <Table caption={caption}>
        <TableHeader>
          <TableRow>
            <TableHead>{nameKey === "organization_name" ? "Organisation" : "User"}</TableHead>
            <TableHead className="text-right">Allowed</TableHead>
            <TableHead className="text-right">Denied</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Bytes</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.items.length === 0 && (
            <TableRow>
              <TableCell colSpan={5} className="text-center py-8 text-foreground/70">No data.</TableCell>
            </TableRow>
          )}
          {report.items.map((row, i) => (
            <TableRow key={i}>
              <TableCell>{(row as Record<string, unknown>)[nameKey] as string ?? "—"}</TableCell>
              <TableCell className="text-right text-primary font-mono">{fmt(row.allowed_count)}</TableCell>
              <TableCell className="text-right text-destructive font-mono">{fmt(row.denied_count)}</TableCell>
              <TableCell className="text-right font-mono">{fmt(row.total_count)}</TableCell>
              <TableCell className="text-right font-mono text-foreground/70">{fmtBytes(row.total_bytes_total)}</TableCell>
            </TableRow>
          ))}
          {/* Totals row */}
          {report.items.length > 0 && (
            <TableRow className="border-t-2 border-border bg-muted/30 font-semibold">
              <TableCell className="text-foreground/70">Totals</TableCell>
              <TableCell className="text-right text-primary font-mono">{fmt(report.totals.allowed_count)}</TableCell>
              <TableCell className="text-right text-destructive font-mono">{fmt(report.totals.denied_count)}</TableCell>
              <TableCell className="text-right font-mono">{fmt(report.totals.total_count)}</TableCell>
              <TableCell className="text-right font-mono text-foreground/70">{fmtBytes(report.totals.total_bytes_total)}</TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

export default function ReportsPage() {
  const [activeTab, setActiveTab] = useState("orgs-weekly");
  const idBase = useId();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<ReportResult>(EMPTY);
  const [error, setError] = useState("");
  // Only the latest request may write; a tab switch invalidates older ones.
  const requestSeq = useRef(0);

  const nameKey = activeTab.startsWith("orgs") ? "organization_name" : "username";

  const load = async (tab = activeTab) => {
    const seq = ++requestSeq.current;
    setReport(EMPTY);
    setError("");
    // Local days, sent as UTC instants. Without dates, the current local week
    // (Monday to Sunday) or month, so the default follows the viewer's zone too.
    let range;
    try {
      range = from || to
        ? localDateRangeToUtc(from, to)
        : localDateRangeToUtc(...defaultReportDays(tab.endsWith("weekly") ? "week" : "month"));
    } catch (err) {
      setLoading(false);
      setError(getErrorMessage(err, "Invalid date range"));
      return;
    }
    setLoading(true);
    try {
      let data: ReportResult;
      if (tab === "orgs-weekly") data = await getOrgWeeklyReport(range);
      else if (tab === "orgs-monthly") data = await getOrgMonthlyReport(range);
      else if (tab === "users-weekly") data = await getUserWeeklyReport(range);
      else data = await getUserMonthlyReport(range);
      if (seq === requestSeq.current) setReport(data ?? EMPTY);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setReport(EMPTY);
      setError(getErrorMessage(err, "Failed to load report"));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  const handleTabChange = (id: string) => {
    requestSeq.current++;
    setLoading(false);
    setActiveTab(id);
    setReport(EMPTY);
  };

  return (
    <RoleGate roles={["global_admin", "org_admin", "user"]}>
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Reports</h1>

      {error ? <ErrorBanner message={error} onRetry={() => load()} /> : null}

      <Card>
        <CardHeader><CardTitle className="text-base">Date Range (optional)</CardTitle></CardHeader>
        <CardContent>
          <div className="flex flex-wrap gap-4 items-end">
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-from`}>From</Label>
              <DateOnlyInput id={`${idBase}-from`} value={from} onChange={setFrom} className="w-40" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-to`}>To</Label>
              <DateOnlyInput id={`${idBase}-to`} value={to} onChange={setTo} className="w-40" />
            </div>
            <Button onClick={() => load()} disabled={loading}>
              <RefreshCw className={`h-4 w-4 mr-2 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
              {loading ? "Loading…" : "Load Report"}
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="space-y-4">
        <Tabs tabs={TABS} activeTab={activeTab} onTabChange={handleTabChange} idBase={idBase} label="Report type" />
        <TabPanel idBase={idBase} activeTab={activeTab}>
          <Card>
            <CardContent className="p-0 pt-2">
              <ReportTable
                report={report}
                nameKey={nameKey as "organization_name" | "username"}
                caption={`${TABS.find((t) => t.id === activeTab)?.label ?? "Report"} report`}
              />
            </CardContent>
          </Card>
        </TabPanel>
      </div>
    </div>
    </RoleGate>
  );
}
