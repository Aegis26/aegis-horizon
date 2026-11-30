import { useEffect, useState } from "react";
import {
  useGetMe, getGetMeQueryKey, useListMembers, getListMembersQueryKey,
} from "@workspace/api-client-react";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getMemberDisplayName } from "@/lib/format";

const MANAGEMENT_ROLES = new Set(["owner", "admin", "manager"]);
const UNASSIGNED = "__unassigned__";

/**
 * Shows who owns a CRM record and lets management (owner, admin, manager)
 * transfer it to another workspace member. Other roles see the owner only.
 */
export function TransferOwnerField({
  orgId, label, currentOwnerId, pending, onTransfer, testId,
}: {
  orgId: string;
  label: string;
  currentOwnerId: string | null | undefined;
  pending: boolean;
  onTransfer: (ownerUserId: string | null) => void;
  testId: string;
}) {
  const { data: me } = useGetMe({ query: { enabled: !!orgId, queryKey: getGetMeQueryKey() } });
  const role = me?.orgs.find((item) => item.org.id === orgId)?.role;
  const canTransfer = Boolean(role && MANAGEMENT_ROLES.has(role));
  const { data: members, isLoading } = useListMembers(orgId, {
    query: { enabled: !!orgId, retry: false, queryKey: getListMembersQueryKey(orgId) },
  });
  const saved = currentOwnerId ?? UNASSIGNED;
  const [selected, setSelected] = useState(saved);
  useEffect(() => setSelected(saved), [saved]);

  const owner = members?.find((m) => m.user.id === currentOwnerId);
  const ownerName = currentOwnerId ? (owner ? getMemberDisplayName(owner) : "Former member") : "Unassigned";

  if (!canTransfer) {
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        <p className="text-sm font-medium" data-testid={`${testId}-readonly`}>{ownerName}</p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Select value={selected} onValueChange={setSelected} disabled={pending || isLoading}>
          <SelectTrigger data-testid={`${testId}-select`} className="sm:flex-1">
            <SelectValue placeholder={isLoading ? "Loading members..." : "Select owner"} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={UNASSIGNED}>Unassigned</SelectItem>
            {currentOwnerId && !owner && <SelectItem value={currentOwnerId}>Former member</SelectItem>}
            {(members ?? []).map((m) => (
              <SelectItem key={m.user.id} value={m.user.id}>{getMemberDisplayName(m)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {selected !== saved && (
          <div className="flex gap-2">
            <Button type="button" variant="ghost" size="sm" className="h-9" onClick={() => setSelected(saved)} disabled={pending}>
              Cancel
            </Button>
            <Button
              type="button" size="sm" className="h-9" disabled={pending}
              data-testid={`${testId}-transfer`}
              onClick={() => onTransfer(selected === UNASSIGNED ? null : selected)}
            >
              {pending ? "Transferring..." : "Transfer"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
