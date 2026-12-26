import type { Trx } from '../database/db.service';
import { notify } from '../notifications/notify';

/** `leaders` et `members` : fiches du groupe après l'opération ; `newLeaders` et `newMembers` : celles qui viennent d'y entrer. */
interface GroupChange { groupId: string; leaders: string[]; members: string[]; newLeaders: string[]; newMembers: string[] }

/**
 * Prévient chacun de ce qui change pour lui, en une notification : une personne de son nouveau chef d'équipe, un chef d'équipe de
 * ses nouvelles personnes. Un nom n'est donné que s'il n'y en a qu'un.
 */
export async function announceGroupChange(trx: Trx, c: GroupChange): Promise<void> {
  const only = (ids: string[]) => (ids.length === 1 ? ids[0] : undefined);
  for (const member of c.members) {
    const gained = (c.newMembers.includes(member) ? c.leaders : c.newLeaders).filter((id) => id !== member);
    if (gained.length > 0) await notify(trx, { to: { employee: member }, kind: 'team.manager_changed', about: only(gained), group: c.groupId });
  }
  for (const leader of c.leaders) {
    const gained = (c.newLeaders.includes(leader) ? c.members : c.newMembers).filter((id) => id !== leader);
    if (gained.length > 0) await notify(trx, { to: { employee: leader }, kind: 'team.member_assigned', about: only(gained), group: c.groupId });
  }
}
