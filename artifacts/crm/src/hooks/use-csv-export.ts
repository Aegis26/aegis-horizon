import { useState } from "react";
import { useToast } from "@/hooks/use-toast";

/** Runs a server CSV export and saves it; the server applies visibility and logs the export. */
export function useCsvExport() {
  const { toast } = useToast();
  const [exporting, setExporting] = useState(false);
  const run = async (fetchCsv: () => Promise<Blob>, filePrefix: string) => {
    setExporting(true);
    try {
      const blob = await fetchCsv();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${filePrefix}-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      const data = (e as { data?: { error?: unknown } } | null)?.data;
      toast({
        title: "Export failed",
        description: typeof data?.error === "string" ? data.error : (e as Error)?.message ?? "Try again.",
        variant: "destructive",
      });
    } finally {
      setExporting(false);
    }
  };
  return { exporting, run };
}
