export interface CanonicalAgentOrderItem {
  id: string;
  name: string;
  isProjectOwner: boolean;
}

export function compareCanonicalAgents(
  left: CanonicalAgentOrderItem,
  right: CanonicalAgentOrderItem,
): number {
  if (left.isProjectOwner !== right.isProjectOwner) {
    return left.isProjectOwner ? -1 : 1;
  }

  const nameOrder = left.name.localeCompare(right.name);
  return nameOrder !== 0 ? nameOrder : left.id.localeCompare(right.id);
}

export function trackAgentOrder(ownerAgentId?: string | null) {
  return (left: CanonicalAgentOrderItem, right: CanonicalAgentOrderItem): number => {
    if (ownerAgentId) {
      const ownerOrder = Number(right.id === ownerAgentId) - Number(left.id === ownerAgentId);
      if (ownerOrder !== 0) return ownerOrder;
    }
    return compareCanonicalAgents(left, right);
  };
}
