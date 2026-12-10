import { lanes, phases, seats,services } from '../intake/service.js';
import { guide } from '../intake/decision.js';
import { authenticate } from './actions.js';
import { ordered,placement,taskLane } from './queue.js';
import { entry,integer } from './rules.js';

function title(call) {
  return services[call.category].name;
}

export function customer(state,id,proof) {
  const call=authenticate(state,id,proof);
  return {
    revision:state.revision,minute:state.minute,id,
    category:title(call),status:phases[call.phase],phase:call.phase,lane:lanes[call.lane],
    reason:call.reason, position:placement(state,call), created:call.created, queued:call.queued,
    claimed:call.claimed,closed:call.closed,result:call.result,attempts:call.attempts,
    article:call.phase === 'self' ? guide(call.category).article : null,
    latest:call.messages.at(-1),
  };
}

export function desk(state,seat) {
  const { active,waiting,who }=taskLane(state,seat);
  const sent=Object.values(state.calls)
    .filter(call => call.phase === 'queued' && call.handoffs.at(-1)?.fromSeat === seat
      && call.handoffs.at(-1)?.acceptedBy === null)
    .map(call => {
      const latest=call.handoffs.at(-1);
      return {
        id:call.id, category:title(call), target:lanes[latest.toLane], queued:call.queued,
        reason:call.reason, waited:state.minute-call.queued,
        notes:latest.notes.map(note => ({ seat:note.seat,minute:note.minute,body:note.body })),
      };
    })
    .sort((a,b) => a.queued-b.queued || state.calls[a.id].serial-state.calls[b.id].serial);
  return {
    revision:state.revision,minute:state.minute,seat,name:who.name,next:waiting[0]?.id ?? null,
    active:active && {
      id:active.id, category:title(active),reason:active.reason,claimed:active.claimed,
      waited:active.claimed-active.queued,messages:active.messages,
      handoffs:active.handoffs.map(row => ({ ...row, fromLaneName:lanes[row.fromLane], toLaneName:lanes[row.toLane] })),
    },
    waiting:waiting.map(call => ({
      id:call.id,category:title(call),queued:call.queued,priority:call.rank === 0,waited:state.minute-call.queued,
      transferred:call.handoffs.some(row => row.toLane === call.lane),
    })),
    sent,
  };
}

export function handoffOptions(state,seatId) {
  const who=entry(seats,seatId,'坐席');
  const active=Object.values(state.calls).filter(call => call.phase === 'active');
  const targets=Object.entries(lanes)
    .filter(([id]) => !who.lanes.includes(id))
    .map(([id,name]) => {
      const queue=ordered(state,id);
      return {
        lane:id,name, depth:queue.length, head:queue[0]?.id ?? null,
        headCategory:queue[0] ? title(queue[0]) : null,
        seatBusy:active.some(call => seats[call.seat]?.lanes?.includes(id)),
      };
    });
  return { revision:state.revision,minute:state.minute,seat:seatId,targets };
}

function stats(calls,now) {
  const queued=calls.filter(row => row.queued !== null);
  const attended=queued.filter(row => row.claimed !== null);
  const waits=attended.filter(row => row.firstClaimed !== null && row.firstQueued !== null)
    .map(row => row.firstClaimed-row.firstQueued).sort((a,b) => a-b);
  const handoffWaits=calls.flatMap(row => row.handoffs)
    .filter(row => row.acceptedMinute !== null).map(row => row.acceptedMinute-row.minute).sort((a,b) => a-b);
  const handoffWaiting=calls.reduce((sum,row) =>
    sum+row.handoffs.filter(item => item.acceptedBy === null && item.toLane === row.lane && row.phase === 'queued').length,0);
  return {
    total:calls.length,everQueued:queued.length,waiting:calls.filter(row => row.phase === 'queued').length,
    inService:calls.filter(row => row.phase === 'active').length,
    resolved:calls.filter(row => row.phase === 'resolved').length,
    selfClosed:calls.filter(row => row.phase === 'resolved' && row.queued === null).length,
    left:calls.filter(row => row.phase === 'left').length,attended:attended.length,
    p90:waits.length ? waits[Math.ceil(waits.length*.9)-1] : null,
    longestOpen:queued.reduce((max,row) => row.phase === 'queued' ? Math.max(max,now-row.queued) : max,0),
    handoffWaiting, handoffServed:handoffWaits.length,
    handoffP90:handoffWaits.length ? handoffWaits[Math.ceil(handoffWaits.length*.9)-1] : null,
  };
}
export function supervision(state) {
  const calls=Object.values(state.calls);
  const summary=stats(calls,state.minute);
  const boards=Object.entries(lanes).map(([id,name]) => ({
    id,name,...stats(calls.filter(row => row.lane === id),state.minute),
    queued:ordered(state,id).map(row => row.id),
  }));
  return { revision:state.revision,minute:state.minute,summary,boards };
}

export function archive(state,id) {
  const call=entry(state.calls,id,'服务');
  const { proof,messages,...document }=call;
  const trail=state.trail.filter(row => row.id === id);
  const firstWait=call.firstClaimed === null || call.firstQueued === null
    ? null : call.firstClaimed-call.firstQueued;
  return { ...document, title:title(call), status:phases[call.phase],
    firstHuman:call.firstClaimed,
    firstWait,
    handoffWaits:call.handoffs.map(row => ({
      seq:row.seq, fromLane:row.fromLane, toLane:row.toLane,
      fromLaneName:lanes[row.fromLane], toLaneName:lanes[row.toLane],
      minute:row.minute, fromSeat:row.fromSeat,
      acceptedBy:row.acceptedBy, acceptedMinute:row.acceptedMinute,
      wait:row.acceptedMinute === null ? null : row.acceptedMinute-row.minute,
      notes:row.notes,
    })),
    closeWait:call.closed === null || call.queued === null ? null : call.closed-call.queued,
    trail, revision:state.revision };
}

export function pageFrom(state,params) {
  const version=integer(params.version ?? state.revision,'证据版本',0,state.revision);
  const after=integer(params.after ?? 0,'证据起点',0,version);
  const size=integer(params.size ?? 16,'页长',1,60);
  if (params.id) entry(state.calls,params.id,'服务');
  const select=state.trail.filter(row => row.seq > after && row.seq <= version
    && (!params.id || row.id === params.id));
  const items=select.slice(0,size);
  return { items,version,id:params.id ?? null,next:select.length > size ? items.at(-1).seq : null };
}
