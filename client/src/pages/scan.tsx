import { useState, useRef, useEffect, useCallback } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useSearch } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { queueScan, getPendingCount, syncPendingScans } from "@/lib/offline-queue";
import { beepScan, beepDuplicate, beepError } from "@/lib/beep";
import {
  ScanLine,
  Check,
  X,
  AlertTriangle,
  Package,
  ArrowDownToLine,
  ArrowUpFromLine,
  FileText,
  Trash2,
  Building2,
  Bluetooth,
  Wifi,
  WifiOff,
  CloudUpload,
} from "lucide-react";
import type { Factory as FactoryType, Garment, UserProfile } from "@shared/schema";

const SCAN_LIST_KEY = "laundrytrack-scan-list";

interface ScannedItem {
  garmentId: string;
  garment?: Garment;
  status: "success" | "error" | "warning";
  message: string;
  timestamp: Date;
}

interface ScanPageProps {
  userProfile: UserProfile | null;
}

export default function ScanPage({ userProfile }: ScanPageProps) {
  const searchParams = useSearch();
  const urlDirection = new URLSearchParams(searchParams).get("direction");
  
  const [location, setLocation] = useState<"factory" | "laundry">(
    userProfile?.role === "factory" ? "factory" : "laundry"
  );
  const [direction, setDirection] = useState<"IN" | "OUT">(() => {
    // A list kept from before carries on in the direction it was scanned in
    try {
      const saved = JSON.parse(localStorage.getItem(SCAN_LIST_KEY) || "null");
      if (saved?.items?.length && (saved.direction === "IN" || saved.direction === "OUT")) return saved.direction;
    } catch {}
    return (urlDirection as "IN" | "OUT") || "IN";
  });
  const [factoryId, setFactoryId] = useState<string>(() => {
    if (userProfile?.factoryId) return userProfile.factoryId;
    try {
      const saved = JSON.parse(localStorage.getItem(SCAN_LIST_KEY) || "null");
      if (saved?.items?.length && typeof saved.factoryId === "string") return saved.factoryId;
    } catch {}
    return "";
  });
  // The list on screen is kept on this device until the batch is completed or
  // cleared, so a refresh, a crash or logging in again doesn't lose it
  const [scannedItems, setScannedItems] = useState<ScannedItem[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(SCAN_LIST_KEY) || "null");
      if (saved && Array.isArray(saved.items)) {
        return saved.items.map((i: any) => ({ ...i, timestamp: new Date(i.timestamp) }));
      }
    } catch {}
    return [];
  });
  const [loggedOut, setLoggedOut] = useState(false);
  const [scanInput, setScanInput] = useState("");
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [pendingCount, setPendingCount] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const { toast } = useToast();

  const isAdmin = userProfile?.role === "admin";

  useEffect(() => {
    try {
      if (scannedItems.length) {
        localStorage.setItem(
          SCAN_LIST_KEY,
          JSON.stringify({ direction, location, factoryId, items: scannedItems }),
        );
      } else {
        localStorage.removeItem(SCAN_LIST_KEY);
      }
    } catch {}
  }, [scannedItems, direction, location, factoryId]);

  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    const interval = setInterval(async () => {
      setPendingCount(await getPendingCount());
    }, 5000);
    getPendingCount().then(setPendingCount);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
      clearInterval(interval);
    };
  }, []);

  const { data: factories } = useQuery<FactoryType[]>({
    queryKey: ["/api/factories"],
    enabled: isAdmin,
  });

  const scanMutation = useMutation({
    mutationFn: async (garmentCode: string) => {
      if (!navigator.onLine) {
        const queued = await queueScan(garmentCode, location, direction);
        setPendingCount(await getPendingCount());
        return { garmentId: garmentCode, queued: true, clientScanId: queued.clientScanId };
      }
      try {
        return await apiRequest("POST", "/api/scan", {
          garmentId: garmentCode,
          location,
          direction,
          factoryId: isAdmin ? factoryId : userProfile?.factoryId,
        });
      } catch (err) {
        // "Failed to fetch": the device says it is online but the server can't
        // be reached (no internet on the Wi-Fi, signal drop). Keep the scan and
        // send it automatically when the connection is back.
        if (err instanceof TypeError) {
          const queued = await queueScan(garmentCode, location, direction);
          setPendingCount(await getPendingCount());
          return { garmentId: garmentCode, queued: true, clientScanId: queued.clientScanId };
        }
        // Logged out (the login ran out): keep the scan on this tablet and send
        // it automatically once someone logs in again
        if (err instanceof Error && err.message.startsWith("401")) {
          const queued = await queueScan(garmentCode, location, direction);
          setPendingCount(await getPendingCount());
          setLoggedOut(true);
          return { garmentId: garmentCode, queued: true, loggedOut: true, clientScanId: queued.clientScanId };
        }
        throw err;
      }
    },
    onSuccess: (response: any) => {
      if (response.alreadyScanned) {
        beepDuplicate();
        toast({ title: "Scanned earlier today", description: response.message });
      }
      const newItem: ScannedItem = {
        garmentId: response.garmentId,
        garment: response.garment,
        status: "success",
        message: response.loggedOut
          ? `Logged out — saved on this tablet, sends when you log in again (${direction} at ${location})`
          : response.queued
          ? `No connection — saved, will send when back online (${direction} at ${location})`
          : response.alreadyScanned
            ? response.message
            : `Scanned ${direction} at ${location}`,
        timestamp: new Date(),
      };
      setScannedItems((prev) => [newItem, ...prev]);

      const element = document.getElementById("scan-list");
      if (element) {
        element.classList.add("success-flash");
        setTimeout(() => element.classList.remove("success-flash"), 500);
      }
    },
    onError: (error: any, garmentCode: string) => {
      // apiRequest errors look like '409: {"message":"…"}'
      let text: string = error?.message || "Scan failed";
      // A blocked label: the jacket needs a new label (an error, not a repeat)
      const isBlocked = text.includes('"blocked":true');
      const isDup = !isBlocked && (text.startsWith("409") || text.includes("duplicate"));
      const json = text.indexOf("{");
      if (json !== -1) {
        try {
          text = JSON.parse(text.slice(json)).message || text;
        } catch {}
      }
      error = { message: text };
      if (isDup) {
        beepDuplicate();
      } else {
        beepError();
      }
      const newItem: ScannedItem = {
        garmentId: garmentCode,
        status: isDup ? "warning" : "error",
        message: error.message || "Scan failed",
        timestamp: new Date(),
      };
      setScannedItems((prev) => [newItem, ...prev]);

      toast({
        title: isBlocked ? "CHANGE THE LABEL" : isDup ? "Already scanned today" : "Scan Error",
        description: error.message,
        variant: isDup ? "default" : "destructive",
      });
    },
  });

  const completeBatchMutation = useMutation({
    mutationFn: async (generateReport: boolean) => {
      const successfulScans = scannedItems.filter((s) => s.status === "success");
      return apiRequest("POST", "/api/batches", {
        location,
        direction,
        factoryId: isAdmin ? factoryId : userProfile?.factoryId,
        garmentIds: successfulScans.map((s) => s.garmentId),
        generateReport,
      });
    },
    onSuccess: (response: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/garments"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/admin"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/factory"] });
      
      toast({
        title: "Batch completed",
        description: `Batch ${response.batchNumber} saved with ${response.totalItems} items.`,
      });
      
      if (response.reportUrl) {
        window.open(response.reportUrl, "_blank");
      }
      
      setScannedItems([]);
      setIsConfirmOpen(false);
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const canScan = isAdmin ? !!factoryId : true;

  // Scans saved today that aren't in a batch (a list that got lost): offer to
  // save them as a batch as they are, without scanning them again
  const looseFactory = isAdmin ? factoryId : userProfile?.factoryId || "";
  const { data: loose } = useQuery<{ count: number }>({
    queryKey: ["/api/scans/unbatched", location, direction, looseFactory],
    queryFn: async () =>
      (
        await fetch(
          `/api/scans/unbatched?location=${location}&direction=${direction}&factoryId=${encodeURIComponent(looseFactory)}`,
          { credentials: "include" },
        )
      ).json(),
    enabled: !!looseFactory && scannedItems.length === 0 && !loggedOut,
    refetchInterval: 30000,
  });
  const saveLoose = useMutation({
    mutationFn: async () =>
      apiRequest("POST", "/api/scans/unbatched/batch", { location, direction, factoryId: looseFactory }),
    onSuccess: (r: any) => {
      queryClient.invalidateQueries();
      toast({ title: "Batch saved", description: `Batch ${r.batchNumber} saved with ${r.totalItems} items.` });
    },
    onError: () => toast({ title: "Batch not saved", description: "Please try again.", variant: "destructive" }),
  });

  const handleScan = useCallback((code: string) => {
    if (!code.trim()) return;
    void beepScan();

    const earlier = scannedItems.find(
      (item) => item.garmentId === code && item.status === "success"
    );
    
    if (earlier) {
      beepDuplicate();
      const firstTime = earlier.timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      const newItem: ScannedItem = {
        garmentId: code,
        status: "warning",
        message: `Already scanned in this batch at ${firstTime} — same label on two garments?`,
        timestamp: new Date(),
      };
      setScannedItems((prev) => [newItem, ...prev]);
      toast({
        title: "Duplicate scan",
        description: `${code} was already scanned in this batch at ${firstTime}. If this is a different garment, two garments have the same label.`,
      });
      return;
    }
    
    scanMutation.mutate(code);
  }, [scannedItems, scanMutation, toast]);

  const scanBufferRef = useRef("");
  const refocusTimer = useRef<ReturnType<typeof setTimeout>>();

  const forceFocus = useCallback(() => {
    if (inputRef.current && document.activeElement !== inputRef.current) {
      inputRef.current.focus();
    }
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && scanInput.trim()) {
      e.preventDefault();
      const code = scanInput.trim();
      setScanInput("");
      scanBufferRef.current = "";
      handleScan(code);
      setTimeout(forceFocus, 0);
      setTimeout(forceFocus, 50);
      setTimeout(forceFocus, 150);
    }
  };

  useEffect(() => {
    forceFocus();

    const handleGlobalKeydown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "SELECT") return;

      if (e.target !== inputRef.current) {
        if (e.key === "Enter") {
          const code = scanBufferRef.current.trim();
          if (code && canScan) {
            scanBufferRef.current = "";
            setScanInput("");
            handleScan(code);
          }
          return;
        }
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          scanBufferRef.current += e.key;
          setScanInput(scanBufferRef.current);
          forceFocus();
        }
      }
    };

    const keepFocused = () => forceFocus();

    const handleBlur = () => {
      clearTimeout(refocusTimer.current);
      refocusTimer.current = setTimeout(forceFocus, 10);
    };

    const input = inputRef.current;
    input?.addEventListener("blur", handleBlur);
    document.addEventListener("keydown", handleGlobalKeydown);
    document.addEventListener("click", keepFocused);
    document.addEventListener("touchend", keepFocused);

    const focusInterval = setInterval(forceFocus, 300);

    return () => {
      input?.removeEventListener("blur", handleBlur);
      document.removeEventListener("keydown", handleGlobalKeydown);
      document.removeEventListener("click", keepFocused);
      document.removeEventListener("touchend", keepFocused);
      clearInterval(focusInterval);
      clearTimeout(refocusTimer.current);
    };
  }, [canScan, handleScan, forceFocus]);

  const successCount = scannedItems.filter((s) => s.status === "success").length;
  const errorCount = scannedItems.filter((s) => s.status === "error").length;
  const warningCount = scannedItems.filter((s) => s.status === "warning").length;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Scanning</h1>
          <p className="text-muted-foreground">Scan garments to record movement</p>
        </div>
        <div className="flex items-center gap-2">
          {pendingCount > 0 && (
            <Badge variant="secondary" className="flex items-center gap-1">
              <CloudUpload className="w-3 h-3" />
              {pendingCount} queued
            </Badge>
          )}
          <Badge variant={isOnline ? "default" : "destructive"} className="flex items-center gap-1">
            {isOnline ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
            {isOnline ? "Online" : "Offline"}
          </Badge>
        </div>
      </div>

      {!loggedOut && scannedItems.length === 0 && !!loose?.count && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border-2 border-amber-500 bg-amber-500/10 p-4"
          data-testid="banner-loose-scans"
        >
          <div>
            <p className="font-bold">
              {loose.count} scan{loose.count === 1 ? "" : "s"} from today {loose.count === 1 ? "isn't" : "aren't"} in a batch
            </p>
            <p className="text-sm">
              They're saved ({direction === "IN" ? "received IN" : "sent OUT"} at the {location}), but the list was
              lost before Complete Batch. Save them as a batch now, then carry on scanning.
            </p>
          </div>
          <Button
            onClick={() => saveLoose.mutate()}
            disabled={saveLoose.isPending}
            data-testid="button-save-loose-batch"
          >
            {saveLoose.isPending ? "Saving…" : `Save ${loose.count} as a batch`}
          </Button>
        </div>
      )}

      {loggedOut && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border-2 border-destructive bg-destructive/10 p-4"
          data-testid="banner-logged-out"
        >
          <div>
            <p className="font-bold text-destructive">LOGGED OUT</p>
            <p className="text-sm">
              Scans are being saved on this tablet{pendingCount ? ` (${pendingCount} waiting)` : ""}. Log in again and
              they send by themselves. Your list stays on the screen.
            </p>
          </div>
          <Button
            variant="destructive"
            data-testid="button-log-in-again"
            onClick={() => queryClient.setQueryData<{ isLoggedIn: boolean }>(["/api/factory/session"], { isLoggedIn: false })}
          >
            Log in again
          </Button>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-lg">Scan Configuration</CardTitle>
              <CardDescription>Set up your scan session</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid gap-4 sm:grid-cols-3">
                {isAdmin && (
                  <div className="space-y-2">
                    <label className="text-sm font-medium">Location</label>
                    <div className="flex items-center gap-2 h-9 px-3 border rounded-md bg-muted/50">
                      <Building2 className="w-4 h-4 text-primary" />
                      <span className="text-sm font-medium">Laundry</span>
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <label className="text-sm font-medium">Direction</label>
                  <Select
                    value={direction}
                    onValueChange={(v) => setDirection(v as "IN" | "OUT")}
                  >
                    <SelectTrigger data-testid="select-direction">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="IN">
                        <div className="flex items-center gap-2">
                          <ArrowDownToLine className="w-4 h-4" />
                          Receiving (IN)
                        </div>
                      </SelectItem>
                      <SelectItem value="OUT">
                        <div className="flex items-center gap-2">
                          <ArrowUpFromLine className="w-4 h-4" />
                          Sending (OUT)
                        </div>
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {isAdmin && (
                  <div className="space-y-2">
                    <label className="text-sm font-medium">Factory</label>
                    <Select value={factoryId} onValueChange={setFactoryId}>
                      <SelectTrigger data-testid="select-factory">
                        <SelectValue placeholder="Select factory" />
                      </SelectTrigger>
                      <SelectContent>
                        {factories?.map((f) => (
                          <SelectItem key={f.id} value={f.id}>
                            {f.name} ({f.code})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          <Card className={!canScan ? "opacity-50" : ""}>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-lg bg-primary/10 flex items-center justify-center">
                    <ScanLine className="w-6 h-6 text-primary" />
                  </div>
                  <div>
                    <CardTitle className="text-lg flex items-center gap-2">
                      Scan Input
                      <Badge variant="outline" className="flex items-center gap-1 text-xs font-normal">
                        <Bluetooth className="w-3 h-3" />
                        Scanner Ready
                      </Badge>
                    </CardTitle>
                    <CardDescription>
                      Netum CS7501 Bluetooth scanner supported
                    </CardDescription>
                  </div>
                </div>
                <Badge variant="outline" className="text-lg px-3 py-1">
                  {successCount} scanned
                </Badge>
              </div>
            </CardHeader>
            <CardContent>
              <Input
                ref={inputRef}
                value={scanInput}
                onChange={(e) => { setScanInput(e.target.value); scanBufferRef.current = e.target.value; }}
                onKeyDown={handleKeyDown}
                placeholder={canScan ? "Scan or type garment ID..." : "Select a factory first"}
                className="text-lg h-14 font-mono"
                disabled={!canScan || scanMutation.isPending}
                autoFocus
                data-testid="input-scan"
              />
              <p className="text-sm text-muted-foreground mt-2">
                Pair your Bluetooth scanner, scan barcode, and it auto-submits. Manual entry: type ID + Enter.
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between">
                <CardTitle className="text-lg">Scanned Items</CardTitle>
                {scannedItems.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setScannedItems([])}
                    className="text-destructive hover:text-destructive"
                    data-testid="button-clear-scans"
                  >
                    <Trash2 className="w-4 h-4 mr-1" />
                    Clear All
                  </Button>
                )}
              </div>
            </CardHeader>
            <CardContent>
              <ScrollArea className="h-[300px]" id="scan-list">
                {scannedItems.length > 0 ? (
                  <div className="space-y-2">
                    {scannedItems.map((item, index) => (
                      <div
                        key={`${item.garmentId}-${index}`}
                        className={`flex items-center justify-between p-3 rounded-lg ${
                          item.status === "success"
                            ? "bg-green-500/10"
                            : item.status === "warning"
                            ? "bg-yellow-500/10"
                            : "bg-red-500/10"
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          <div
                            className={`w-8 h-8 rounded-full flex items-center justify-center ${
                              item.status === "success"
                                ? "bg-green-500/20 text-green-600"
                                : item.status === "warning"
                                ? "bg-yellow-500/20 text-yellow-600"
                                : "bg-red-500/20 text-red-600"
                            }`}
                          >
                            {item.status === "success" ? (
                              <Check className="w-4 h-4" />
                            ) : item.status === "warning" ? (
                              <AlertTriangle className="w-4 h-4" />
                            ) : (
                              <X className="w-4 h-4" />
                            )}
                          </div>
                          <div>
                            <code className="font-mono text-sm font-medium">
                              {item.garmentId}
                            </code>
                            <p className="text-xs text-muted-foreground">
                              {item.message}
                            </p>
                          </div>
                        </div>
                        <span className="text-xs text-muted-foreground">
                          {item.timestamp.toLocaleTimeString()}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center h-full text-center py-12">
                    <Package className="w-12 h-12 text-muted-foreground/50 mb-3" />
                    <p className="font-medium text-muted-foreground">No items scanned</p>
                    <p className="text-sm text-muted-foreground">
                      Scan barcodes to add items to this batch
                    </p>
                  </div>
                )}
              </ScrollArea>
            </CardContent>
          </Card>
        </div>

        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Batch Summary</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-3 gap-3">
                <div className="text-center p-3 rounded-lg bg-green-500/10">
                  <p className="text-2xl font-bold text-green-600">{successCount}</p>
                  <p className="text-xs text-muted-foreground">Success</p>
                </div>
                <div className="text-center p-3 rounded-lg bg-yellow-500/10">
                  <p className="text-2xl font-bold text-yellow-600">{warningCount}</p>
                  <p className="text-xs text-muted-foreground">Warnings</p>
                </div>
                <div className="text-center p-3 rounded-lg bg-red-500/10">
                  <p className="text-2xl font-bold text-red-600">{errorCount}</p>
                  <p className="text-xs text-muted-foreground">Errors</p>
                </div>
              </div>

              <Separator />

              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Location</span>
                  <span className="font-medium capitalize">{location}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Direction</span>
                  <span className="font-medium">{direction}</span>
                </div>
                {(factoryId || userProfile?.factoryId) && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Factory</span>
                    <span className="font-medium">
                      {factories?.find((f) => f.id === (factoryId || userProfile?.factoryId))?.name || "Selected"}
                    </span>
                  </div>
                )}
              </div>

              <Separator />

              <div className="space-y-2">
                <Button
                  className="w-full"
                  disabled={successCount === 0 || completeBatchMutation.isPending}
                  onClick={() => setIsConfirmOpen(true)}
                  data-testid="button-complete-batch"
                >
                  <Check className="w-4 h-4 mr-2" />
                  Complete Batch
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      <AlertDialog open={isConfirmOpen} onOpenChange={setIsConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Complete Batch</AlertDialogTitle>
            <AlertDialogDescription>
              You are about to save a batch of {successCount} garments.
              {direction === "IN" && " These garments will be marked as received."}
              {direction === "OUT" && " These garments will be marked as sent."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col sm:flex-row gap-2">
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant="outline"
              onClick={() => completeBatchMutation.mutate(true)}
              disabled={completeBatchMutation.isPending}
              data-testid="button-save-print"
            >
              <FileText className="w-4 h-4 mr-2" />
              Save & Print Report
            </Button>
            <AlertDialogAction
              onClick={() => completeBatchMutation.mutate(false)}
              disabled={completeBatchMutation.isPending}
              data-testid="button-save-batch"
            >
              Save Batch
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
