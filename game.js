'use strict';

const $ = id => document.getElementById(id);
const arena = createArena($('arena'));
const difficulties = ['Fácil','Média','Difícil'];
const descriptions={
  curie:'Pioneira da radioatividade.',
  mendeleev:'Organizou a tabela periódica.',
  lavoisier:'Investigou a combustão e o papel do oxigênio.',
  franklin:'Usou difração de raios X para estudar o DNA.',
};
const forfeitLabels = {
  forfeit: 'O duelo terminou por desistência.',
  disconnect: 'O duelo terminou por desconexão.',
};
let state, view='arena', connected=false, pending=false, inFlight=null;
let dismissed, lastBattle='', lastDashboard='', sceneKey='', deadline=null;
let lastFighters='', lastRoom='', celebratedMatch='';
let serverClock={at:0,now:0};

try { dismissed=sessionStorage.getItem('reacao-dismissed'); } catch {}

function make(tag,text,className) {
  const element=document.createElement(tag);
  if(text!==undefined) element.textContent=text;
  if(className) element.className=className;
  return element;
}

for(const [id,chemist] of Object.entries(chemists)) {
  const label=make('label');
  const radio=make('input');
  radio.name='chemist';
  radio.type='radio';
  radio.value=id;
  radio.checked=id==='curie';
  const chip=make('span',chemist.symbol,'element');
  chip.style.setProperty('--chip',chemist.color);
  chip.setAttribute('aria-hidden','true');
  const info=make('span',undefined,'roster-info');
  info.append(make('strong',chemist.name),make('small',descriptions[id]));
  label.append(radio,chip,info);
  radio.addEventListener('change',render);
  $('roster').append(label);
}

function selectedChemist() {
  return document.querySelector('[name=chemist]:checked').value;
}

function showScene(theme,players) {
  const key=[theme,...players].join(':');
  if(key===sceneKey) return;
  sceneKey=key;
  arena.show(theme,players);
  $('arena-name').textContent=arenas[theme].name.toLocaleUpperCase('pt-BR');
  $('stage-detail').textContent=arenas[theme].detail;
}

function sayError(message='') {
  $('error').textContent=message;
  $('error').hidden=!message;
}

function setView(next,{focusRanking=false}={}) {
  if(!state?.authenticated && next!=='study') next='auth';
  view=next;
  $('auth-view').hidden=next!=='auth';
  $('account-nav').hidden=!state?.authenticated;
  $('arena-view').hidden=next!=='arena';
  $('dashboard-view').hidden=next!=='dashboard';
  $('history-view').hidden=next!=='history';
  $('profile-view').hidden=next!=='profile';
  $('ranking-view').hidden=next!=='ranking';
  $('training-view').hidden=next!=='training';
  $('study-view').hidden=next!=='study';
  $('dashboard-tab').setAttribute('aria-pressed',String(next==='dashboard'));
  $('menu-tab').setAttribute('aria-pressed',String(next==='arena'));
  $('history-tab').setAttribute('aria-pressed',String(next==='history'));
  $('profile-tab').setAttribute('aria-pressed',String(next==='profile'));
  $('ranking-tab').setAttribute('aria-pressed',String(next==='ranking'));
  render();
  if(next==='history') loadHistory(1);
  if(next==='dashboard') refreshDashboardProgress();
  if(next==='ranking') loadRanking({focusOwn:focusRanking});
}
$('dashboard-progress-retry').addEventListener('click',refreshDashboardProgress);
$('dashboard-tab').addEventListener('click',()=>setView('dashboard'));
$('dashboard-arena').addEventListener('click',()=>setView('arena'));
$('dashboard-training').addEventListener('click',()=>practice.open());
$('dashboard-training-history').addEventListener('click',()=>practice.openHistory());
$('dashboard-study').addEventListener('click',()=>study.resume());
$('ranking-tab').addEventListener('click',()=>setView('ranking'));
$('ranking-retry').addEventListener('click',()=>loadRanking());
$('ranking-search').addEventListener('submit',event=>{
  event.preventDefault();
  rankingName=$('ranking-player').value.trim();
  $('ranking-clear-search').hidden=!rankingName;
  loadRanking();
});
$('ranking-clear-search').addEventListener('click',()=>{
  clearRankingSearch();
  loadRanking();
  $('ranking-player').focus();
});
$('ranking-period').addEventListener('change',()=>loadRanking());
$('result-ranking').addEventListener('click',()=>{
  $('ranking-period').value='all';
  clearRankingSearch();
  setView('ranking',{focusRanking:true});
});
$('menu-tab').addEventListener('click',()=>setView('arena'));
$('history-tab').addEventListener('click',()=>setView('history'));
$('profile-history').addEventListener('click',()=>setView('history'));
$('profile-tab').addEventListener('click',()=>{
  if(view==='profile') return;
  setView('profile');
  loadProfile();
});
$('profile-retry').addEventListener('click',loadProfile);

let rankingLoad, rankingName='';

function clearRankingSearch() {
  rankingName=$('ranking-player').value='';
  $('ranking-clear-search').hidden=true;
}
function rankingRow(entry,index) {
  const row=make('li',undefined,'ranking-row');
  if(entry.you) row.dataset.you='true';
  row.style.setProperty('--delay',Math.min(index,8)*35+'ms');
  const details=make('details');
  const summary=make('summary');
  const name=make('span',entry.name+(entry.you ? ' (você)' : ''),'ranking-row-name');
  summary.append(make('span',entry.position+'º','ranking-position'),name,
    make('strong',entry.points+' pts','ranking-points'));
  details.append(summary);
  const stats=make('dl',undefined,'ranking-details');
  for(const [label,value] of [
    ['Vitórias',entry.wins],['Empates',entry.draws],['Derrotas',entry.losses],
    ['Confronto direto',entry.direct],['Acertos difíceis',entry.hardHits],['Viradas',entry.comebacks],
  ]) {
    const item=make('div');
    item.append(make('dt',label),make('dd',String(value)));
    stats.append(item);
  }
  details.append(stats);
  row.append(details);
  return row;
}

function renderRankingPodium(entries,rows) {
  const podium=$('ranking-podium');
  const places=$('ranking-podium-places');
  const groups=[1,2,3].map(position=>entries.flatMap((entry,index)=>entry.position===position ? [{entry,index}] : []));
  podium.hidden=!groups.some(group=>group.length);
  places.replaceChildren(...groups.flatMap((group,index)=>{
    if(!group.length) return [];
    const position=index+1;
    const tower=make('div',undefined,'podium-place');
    tower.dataset.position=position;
    const occupants=make('div',undefined,'podium-occupants');
    const visible=group.slice(0,3);
    for(const {entry,index} of visible) {
      const chemistId=Object.hasOwn(chemists,entry.chemist) ? entry.chemist : 'curie';
      const figure=make('button',undefined,'podium-player');
      figure.type='button';
      figure.setAttribute('aria-label','Ver desempenho de '+entry.name+' em '+position+'º lugar');
      figure.title=chemists[chemistId].name;
      const avatar=make('canvas',undefined,'podium-avatar');
      avatar.setAttribute('aria-hidden','true');
      drawPodiumChemist(avatar,chemistId,position);
      figure.append(make('span',entry.name,'podium-name'),avatar);
      figure.addEventListener('click',()=>focusRankingRow(rows[index]));
      occupants.append(figure);
    }
    if(group.length>visible.length) {
      const more=make('button','Ver outros empatados','podium-more');
      more.type='button';
      more.addEventListener('click',()=>focusRankingRow(rows[group[visible.length].index]));
      occupants.append(more);
    }
    const base=make('div',undefined,'podium-base');
    const glass=make('canvas',undefined,'podium-glass');
    glass.setAttribute('aria-hidden','true');
    drawPodiumGlass(glass,position);
    base.append(glass,make('strong',position+'º'));
    tower.append(occupants,base);
    return [tower];
  }));
}

function focusRankingRow(row) {
  const details=row.querySelector('details');
  details.open=true;
  row.querySelector('summary').focus({preventScroll:true});
  row.scrollIntoView({block:'center',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
}

async function loadRanking({focusOwn=false}={}) {
  if(!state?.authenticated) return;
  rankingLoad?.abort();
  const controller=new AbortController();
  rankingLoad=controller;
  const account=state.account.id;
  const current=()=>!controller.signal.aborted && state?.account?.id===account;
  const status=$('ranking-status');
  const list=$('ranking-list');
  const jump=$('ranking-find-own');
  const ownList=$('ranking-own-list');
  status.textContent='Carregando ranking…';
  list.replaceChildren();
  renderRankingPodium([],[]);
  $('ranking-own').hidden=jump.hidden=true;
  ownList.replaceChildren();
  jump.onclick=null;
  $('ranking-retry').hidden=true;
  try {
    const query=new URLSearchParams({period:$('ranking-period').value,name:rankingName});
    const response=await fetch('/api/ranking?'+query,{
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]),
    });
    if(!current()) return;
    if(response.status===401) {
      await poll();
      return;
    }
    if(!response.ok) throw new Error('Ranking indisponível');
    const {entries,own,hasMore}=await response.json();
    if(!current()) return;
    const rows=entries.map(rankingRow);
    list.replaceChildren(...rows);
    renderRankingPodium(rankingName ? [] : entries,rows);
    if(!entries.length) {
      status.textContent=rankingName ? 'Nenhum jogador encontrado neste período.' : 'Nenhum duelo concluído neste período.';
    } else {
      status.textContent=hasMore ? 'Mostrando os primeiros 50 resultados. Use a busca para encontrar um jogador.' : '';
    }
    const ownRow=own ? rankingRow(own,0) : rows.find(row=>row.dataset.you);
    if(own) ownList.append(ownRow);
    $('ranking-own').hidden=!own;
    jump.hidden=!ownRow;
    if(ownRow) jump.onclick=()=>focusRankingRow(ownRow);
    if(focusOwn && view==='ranking') {
      if(ownRow) focusRankingRow(ownRow);
      else {
        status.textContent='Você ainda não tem posição neste período.';
        status.focus();
      }
    }
  } catch {
    if(!current()) return;
    status.textContent='Não foi possível carregar o ranking.';
    $('ranking-retry').hidden=false;
  }
}

let profileLoad;
async function loadProfile() {
  const requestId=Symbol();
  const accountId=state?.account?.id;
  profileLoad=requestId;
  $('profile-status').textContent='Carregando seu perfil…';
  $('profile-status').hidden=false;
  $('profile-content').hidden=true;
  $('profile-retry').hidden=true;
  try {
    const response=await fetch('/api/profile',{signal:AbortSignal.timeout(5000)});
    if(!response.ok) throw new Error('Perfil indisponível');
    const data=await response.json();
    if(profileLoad!==requestId || state?.account?.id!==accountId) return;
    const chemist=chemists[data.chemist];
    $('profile-name').textContent=data.name;
    $('profile-display-name').value=data.name;
    $('profile-edit-status').textContent='';
    const account=state.account;
    $('profile-account').textContent=account.email+' · Conta '+account.id+' · Desde '+new Date(account.created*1000).toLocaleDateString('pt-BR');
    $('profile-chemist').textContent='Último químico escolhido · '+chemist.name;
    $('profile-element').textContent=chemist.symbol;
    $('profile-element').style.setProperty('--chip',chemist.color);
    const matches=data.wins+data.losses+data.draws;
    const metrics=[
      ['Duelos',matches],['Vitórias',data.wins],['Derrotas',data.losses],['Empates',data.draws],
      ['Pontos',data.points],['Erros',data.errors],['Em branco',data.unanswered],
      ['Precisão nas respostas marcadas',data.accuracy===null ? '—' : data.accuracy+'%'],
    ];
    $('profile-stats').replaceChildren(...metrics.map(([label,value])=>{
      const metric=make('div');
      metric.append(make('dt',label),make('dd',String(value)));
      return metric;
    }));
    $('profile-topics').hidden=!data.topics.length;
    $('profile-topic-rows').replaceChildren(...data.topics.map(({topic,hits,errors,unanswered})=>{
      const row=make('tr');
      const heading=make('th');
      heading.scope='row';
      const lesson=make('button',topic,'link-button');
      lesson.type='button';
      lesson.setAttribute('aria-label','Abrir aula de '+topic);
      lesson.addEventListener('click',()=>study.open(topic));
      heading.append(lesson);
      row.append(heading,...[hits,errors,unanswered].map(value=>make('td',String(value))));
      return row;
    }));
    $('profile-status').textContent=matches ? '' : 'Seu desempenho aparece aqui após o primeiro duelo.';
    $('profile-status').hidden=matches>0;
    $('profile-content').hidden=false;
  } catch {
    if(profileLoad!==requestId || state?.account?.id!==accountId) return;
    $('profile-status').textContent='Não foi possível carregar o perfil.';
    $('profile-retry').hidden=false;
  }
}
$('profile-edit').addEventListener('submit',async event=>{
  event.preventDefault();
  if(pending) return;
  pending=true;
  const save=$('profile-save');
  const input=$('profile-display-name');
  const status=$('profile-edit-status');
  save.disabled=input.disabled=true;
  status.textContent='Salvando…';
  try {
    if(inFlight) await inFlight;
    if(!state?.authenticated) return;
    const response=await fetch('/api/profile',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name:input.value}),signal:AbortSignal.timeout(5000),
    });
    if(response.status===401) {
      await request('state');
      return;
    }
    const data=await response.json();
    if(!response.ok) {
      status.textContent=data.error;
      input.focus();
      return;
    }
    $('profile-name').textContent=input.value=data.name;
    status.textContent='Nome salvo.';
    await request('state');
  } catch {
    status.textContent='Não foi possível salvar o nome. Tente novamente.';
  } finally {
    pending=false;
    save.disabled=input.disabled=false;
    render();
  }
});

$('how').addEventListener('click',()=>$('instructions').showModal());
$('player-name').addEventListener('input',render);

function renderSettings(rules) {
  if(!rules) return;
  $('how').disabled=false;
  const rows=[
    ['Modo','Duelo online · 1 × 1'],['Rodadas','Até '+rules.rounds],
    ['Tempo',rules.roundSeconds+' s para a primeira resposta · '+rules.responseSeconds+' s para a segunda'],
    ['Dificuldade','Fácil → Média → Difícil'],['Conteúdo','Simulado P2 · Química orgânica e biomoléculas'],
  ];
  $('settings-list').replaceChildren(...rows.flatMap(([label,value])=>[make('dt',label),make('dd',value)]));
  $('instructions-list').replaceChildren(...[
    'Escolha um químico e clique em Ficar pronto. A fila reúne dois jogadores prontos.',
    'Toque em uma alternativa ou use as teclas 1 a 4. Cada acerto vale um ponto.',
    'O relógio começa em '+rules.roundSeconds+' s. Após a primeira resposta, o outro jogador tem '+rules.responseSeconds+' s.',
    'Se só um acertar, o oponente perde '+rules.hitDamage+' PV. A cada '+rules.specialThreshold+' acertos, o especial pode tirar '+rules.specialDamage+' PV. Se ambos acertarem, os dois esquivam. Se ninguém acertar, ninguém perde vida.',
    'Vence quem nocautear o oponente ou tiver mais vida após '+rules.rounds+' rodadas. Vidas iguais dão empate.',
  ].map(line=>make('li',line)));
}

function renderRoom(match) {
  const queued=state?.ready;
  const players=match ? match.players : [
    {name:$('player-name').value.trim() || 'Você',chemist:selectedChemist()},
    null,
  ];
  const statuses=match ? match.connections.map((online,index)=>(index===match.side ? connected : online) ? 'Pronto' : 'Reconectando') :
    [!connected ? 'Reconectando' : queued ? 'Pronto' : 'Conectado','Aguardando'];
  const signature=JSON.stringify([players,statuses,match?.side]);
  if(signature===lastRoom) return;
  lastRoom=signature;
  $('room-players').replaceChildren(...players.map((player,index)=>{
    const slot=make('div',undefined,'room-player');
    const heading=make('span','Jogador '+(index+1)+(index===(match?.side ?? 0) ? ' · você' : ''),'slot-label');
    const indicator=make('span',statuses[index],'presence');
    indicator.dataset.status=statuses[index];
    slot.append(heading,indicator,make('strong',player?.name || 'Vaga aberta'),
      make('small',player ? chemists[player.chemist].name : 'Buscando um oponente pronto'));
    return slot;
  }));
}

function duelList(items) {
  const list=make('ul');
  for(const item of items) {
    const row=make('li');
    const rounds=item.rounds===1 ? '1 rodada resolvida' : item.rounds+' rodadas resolvidas';
    const details=make('button','Detalhes','link-button');
    details.type='button';
    details.setAttribute('aria-label','Detalhes do duelo contra '+item.opponent);
    details.addEventListener('click',()=>openHistoryResult(item.id));
    const info=make('span','Contra '+item.opponent+' · '+rounds);
    const date=new Date(item.ended*1000).toLocaleDateString('pt-BR');
    info.append(make('small',item.outcome+' · '+date));
    row.append(info,details);
    list.append(row);
  }
  return list;
}

function renderDashboard() {
  const recent=state.history.slice(0,3);
  const signature=JSON.stringify([state.account.id,state.profile.name,recent,state.reviewTopics]);
  if(signature===lastDashboard) return;
  lastDashboard=signature;
  $('dashboard-name').textContent='Olá, '+state.profile.name+'!';
  $('dashboard-recent').replaceChildren(make('h3','Duelos recentes'),
    recent.length ? duelList(recent) : make('p','Seus duelos concluídos aparecerão aqui.','panel-note'));
  renderReviewTopics($('dashboard-topics'));
}

let dashboardProgressLoad;
async function refreshDashboardProgress() {
  if(view!=='dashboard' || !state?.authenticated) return;
  dashboardProgressLoad?.abort();
  const controller=new AbortController();
  dashboardProgressLoad=controller;
  const accountId=state.account.id;
  const status=$('dashboard-progress-status');
  const retry=$('dashboard-progress-retry');
  const progress=$('dashboard-progress');
  const current=()=>!controller.signal.aborted && state?.account?.id===accountId;

  status.textContent='Carregando progresso…';
  retry.hidden=true;
  progress.hidden=true;
  $('dashboard-study').textContent='Laboratório de estudos';
  try {
    const response=await fetch('/api/dashboard',{
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]),
    });
    if(!current()) return;
    if(response.status===401) {
      await poll();
      return;
    }
    if(!response.ok) throw new Error('Progresso indisponível');
    const {study,training}=await response.json();
    if(!current()) return;
    $('dashboard-lessons').textContent=study.completed+' de '+study.total;
    if(study.completed>0 && study.completed<study.total) $('dashboard-study').textContent='Continuar estudos';
    $('dashboard-attempts').textContent=training.attempts;
    $('dashboard-hits').textContent=training.questions ? training.hits+' de '+training.questions : '—';
    status.textContent='';
    progress.hidden=false;
  } catch {
    if(!current()) return;
    status.textContent='Não foi possível carregar seu progresso.';
    retry.hidden=false;
  }
}

function renderReviewTopics(content) {
  const topics=state?.reviewTopics || [];
  if(!topics.length) {
    content.replaceChildren();
    return;
  }
  const suggestions=make('div',undefined,'study-actions');
  suggestions.append(...topics.map(({topic,misses})=>{
    const button=make('button',topic+' · '+misses+(misses===1 ? ' erro' : ' erros'),'link-button');
    button.type='button';
    button.addEventListener('click',()=>study.open(topic));
    return button;
  }));
  content.replaceChildren(make('h3','Sugestões de revisão'),
    make('p','Temas com mais erros nos seus últimos duelos.'),suggestions);
}

let historyPage=1, historySearch={};
let historyLoad;
async function loadHistory(page) {
  historyLoad?.abort();
  const controller=new AbortController();
  historyLoad=controller;
  const accountId=state.account.id;
  historyPage=page;
  const filter=$('history-filter').value;
  const status=$('history-status');
  const content=$('history-list');
  $('history-prev').disabled=$('history-next').disabled=true;
  $('history-retry').hidden=true;
  content.replaceChildren();
  status.textContent='Carregando duelos…';
  renderReviewTopics($('history-topics'));
  try {
    const query=new URLSearchParams({page,outcome:filter,...historySearch});
    const response=await fetch('/api/history?'+query,{
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]),
    });
    if(controller.signal.aborted || state?.account?.id!==accountId) return;
    if(response.status===401) {
      await request('state');
      return;
    }
    if(!response.ok) throw new Error('Histórico indisponível');
    const data=await response.json();
    if(controller.signal.aborted || state?.account?.id!==accountId) return;
    if(data.items.length) content.replaceChildren(duelList(data.items));
    status.textContent=data.items.length ? 'Página '+page : 'Nenhum duelo encontrado.';
    $('history-prev').disabled=page===1;
    $('history-next').disabled=!data.hasNext;
  } catch {
    if(controller.signal.aborted || state?.account?.id!==accountId) return;
    status.textContent='Não foi possível carregar o histórico.';
    $('history-prev').disabled=page===1;
    $('history-retry').hidden=false;
  }
}

function clearHistorySearch() {
  historySearch={};
  $('history-opponent').value=$('history-from').value=$('history-to').value='';
  $('history-to').setCustomValidity('');
  $('history-clear-search').hidden=true;
}

$('history-search').addEventListener('submit',event=>{
  event.preventDefault();
  const from=$('history-from');
  const to=$('history-to');
  if(from.value && to.value && from.value>to.value) {
    to.setCustomValidity('A data final deve ser igual ou posterior à inicial.');
    to.reportValidity();
    return;
  }
  historySearch={};
  const opponent=$('history-opponent').value.trim();
  if(opponent) historySearch.opponent=opponent;
  if(from.value) historySearch.since=new Date(from.value+'T00:00:00').getTime()/1000;
  if(to.value) {
    const end=new Date(to.value+'T00:00:00');
    end.setDate(end.getDate()+1);
    historySearch.until=end.getTime()/1000;
  }
  $('history-clear-search').hidden=!Object.keys(historySearch).length;
  loadHistory(1);
});
for(const id of ['history-from','history-to']) {
  $(id).addEventListener('input',()=>$('history-to').setCustomValidity(''));
}
$('history-clear-search').addEventListener('click',()=>{
  clearHistorySearch();
  loadHistory(1);
  $('history-opponent').focus();
});
$('history-filter').addEventListener('change',()=>loadHistory(1));
$('history-prev').addEventListener('click',()=>loadHistory(historyPage-1));
$('history-next').addEventListener('click',()=>loadHistory(historyPage+1));
$('history-retry').addEventListener('click',()=>loadHistory(historyPage));

function renderFighters(match,animatePoints) {
  const signature=JSON.stringify([match.id,match.hp,match.charge,match.scores,match.phase,match.round,match.connections,connected]);
  if(signature===lastFighters) return;
  lastFighters=signature;
  $('fighters').replaceChildren(...match.players.map((player,index)=>{
    const card=make('div',undefined,'fighter');
    const life=make('progress');
    life.max=100;
    life.value=match.hp[index];
    life.setAttribute('aria-label','Vida de '+player.name);
    const special=make('progress',undefined,'special-meter');
    const firing=match.phase==='reveal' && match.result.specials?.[index];
    special.max=match.specialThreshold;
    special.value=firing ? special.max : match.charge[index];
    special.setAttribute('aria-label','Especial de '+player.name);
    const status=make('small',firing ? 'ESPECIAL LANÇADO' : 'ESPECIAL '+special.value+'/'+special.max,'special-label');
    const header=make('div',undefined,'fighter-heading');
    header.append(make('strong',player.name+(index===match.side ? ' (você)' : '')),
      make('span',match.scores[index]+' pt','fighter-score'));
    if(animatePoints && match.result.correct[index]) header.append(make('span','+1','point-gain'));
    const online=index===match.side ? connected : match.connections?.[index];
    const connection=make('span',online ? 'Conectado' : 'Reconectando','presence');
    connection.dataset.status=connection.textContent;
    connection.hidden=match.phase==='finished';
    card.append(header,make('small',chemists[player.chemist].name+' · '+match.hp[index]+' PV'),life,status,special,connection);
    return card;
  }));
}

function resultMetadata(match) {
  const duration=match.duration===null ? 'Duração indisponível' :
    Math.floor(match.duration/60)+' min '+String(match.duration%60).padStart(2,'0')+' s';
  const winner=match.winner===null ? 'Empate' : 'Vencedor · '+match.players[match.winner].name;
  return winner+' · '+duration;
}

function reviewItem(entry,explain=false) {
  const label=option=>option.letter+') '+option.text;
  const item=make('li');
  const correct=entry.answer?.letter===entry.correct.letter;
  item.append(make('strong',entry.prompt),make('span','Correta · '+label(entry.correct)));
  if(!correct) item.append(make('span',entry.answer ? 'Sua resposta · '+label(entry.answer) : 'Sem resposta'));
  else item.append(make('span','Você acertou','review-correct'));
  if(explain) item.append(make('p',entry.explanation));
  return item;
}

async function openHistoryResult(id) {
  const dialog=$('history-detail');
  const content=$('history-detail-content');
  content.replaceChildren(make('p','Carregando…','panel-note'));
  dialog.showModal();
  const load=new AbortController();
  dialog.addEventListener('close',()=>load.abort(),{once:true});
  try {
    const response=await fetch('/api/history/'+encodeURIComponent(id),{
      signal:AbortSignal.any([load.signal,AbortSignal.timeout(5000)]),
    });
    if(!response.ok) throw new Error('Histórico indisponível');
    const match=await response.json();
    if(load.signal.aborted) return;
    const players=make('ul',undefined,'history-score');
    players.append(...match.players.map((player,index)=>make('li',
      player.name+' · '+chemists[player.chemist].name+' · '+match.scores[index]+' pt')));
    const key=make('details',undefined,'answer-key');
    const list=make('ol');
    list.append(...match.summary.review.map(entry=>reviewItem(entry,true)));
    key.append(make('summary','Ver gabarito'),list);
    content.replaceChildren(make('h3',outcome(match)),make('p',resultMetadata(match),'panel-note'),players);
    if(match.summary.review.length) content.append(key);
  } catch {
    if(!load.signal.aborted) content.replaceChildren(make('p','Não foi possível carregar o duelo.','panel-note'));
  }
}

function renderSummary(match) {
  const deck=$('battle-summary');
  if(deck.dataset.match===match.id) return;
  deck.dataset.match=match.id;
  const {points,review,hits,errors,accuracy,bestStreak,unanswered}=match.summary;
  const total=review.length;
  $('battle-points').textContent=points+(points===1 ? ' ponto' : ' pontos');
  $('battle-total').textContent=total ? 'de '+total+(total===1 ? ' possível' : ' possíveis') : 'Nenhuma rodada concluída';
  $('result-meta').textContent=resultMetadata(match);
  $('result-players').replaceChildren(...match.players.map((player,index)=>{
    const line=make('div',undefined,'result-player');
    const name=make('span',undefined);
    name.append(make('strong',player.name+(index===match.side ? ' (você)' : '')),make('small',chemists[player.chemist].name));
    line.append(name,make('strong',match.scores[index]+' pt','fighter-score'));
    return line;
  }));
  const stats=[['Acertos',hits],['Erros',errors],['Em branco',unanswered],['Precisão',accuracy===null ? '—' : accuracy+'%'],['Melhor sequência',bestStreak]];
  $('result-stats').replaceChildren(...stats.map(([label,value])=>{
    const group=make('div');
    group.append(make('dt',label),make('dd',String(value)));
    if(label==='Precisão') group.title='Calculada sobre as respostas marcadas';
    return group;
  }));

  const topics=[...new Set(review.map(item=>item.topic))];
  const missed=review.filter(entry=>entry.answer?.letter!==entry.correct.letter);
  $('learning').hidden=!total;
  $('topics').textContent=topics.join(' · ')+(missed.length ? '' : ' · Você acertou todas as questões.');
  $('missed-review').hidden=!missed.length;
  $('missed-review').open=false;
  $('missed-list').replaceChildren(...missed.map(entry=>reviewItem(entry,true)));
  $('answer-key').hidden=false;
  $('answer-key').open=false;
  $('review-list').replaceChildren(...(total ? review.map(entry=>reviewItem(entry)) : [make('li','Nenhuma rodada concluída.')]));
}

function playResultEffect(match) {
  if(view!=='arena' || match.id===celebratedMatch || match.winner===null) return;
  celebratedMatch=match.id;
  if(matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const layer=$('result-effect');
  const won=match.winner===match.side;
  const elements=['H','He','C','N','O','Ne','Na','Mg','Si','Cl','K','Ca','Fe','Cu','Zn','Ag','Au','Ra'];
  const count=won ? elements.length : 24;
  const pieces=Array.from({length:count},(_,index)=>{
    const piece=make('span',won ? elements[index] : '',won ? 'element-flight' : 'blast-spark');
    if(won) {
      piece.style.setProperty('--left',(5+index*37%90)+'%');
      piece.style.setProperty('--drift',(index%2 ? 1 : -1)*(30+index*13%100)+'px');
      piece.style.setProperty('--tilt',(index%2 ? 1 : -1)*(10+index*7%30)+'deg');
      piece.style.setProperty('--delay',index%6*85+'ms');
      piece.style.setProperty('--particle-color',index%3===0 ? '#d0b3ff' : '#e0ff86');
    } else {
      const angle=index*2.399;
      const distance=95+index*73%280;
      piece.style.setProperty('--dx',Math.cos(angle)*distance+'px');
      piece.style.setProperty('--dy',Math.sin(angle)*distance*.68+'px');
      piece.style.setProperty('--tilt',index*37+'deg');
      piece.style.setProperty('--particle-color',index%3===0 ? '#ffb56e' : '#f87e92');
    }
    return piece;
  });
  if(!won) pieces.unshift(make('span',undefined,'blast-core'),make('span',undefined,'blast-ring'));
  layer.replaceChildren(...pieces);
  setTimeout(()=>pieces.forEach(piece=>piece.remove()),3100);
}

function renderDuel(match) {
  const signature=JSON.stringify([match,connected,pending]);
  deadline=match.deadline;
  const finished=match.phase==='finished';
  const reveal=match.phase==='reveal';
  const responseWindow=match.phase==='question' && match.answered.some(Boolean);
  const resultKey=match.id+':'+match.round+':'+match.phase;
  const phaseChanged=resultKey!==lastBattle;
  if(phaseChanged) {
    lastBattle=resultKey;
    if(reveal) arena.animate(match.result);
    else if(finished && match.result?.finisher) arena.showKnockout(match.result.damaged);
    else arena.clear();
  }
  if($('duel').dataset.state===signature) return;
  $('duel').dataset.state=signature;
  showScene(match.arena,match.players.map(player=>player.chemist));
  renderFighters(match,phaseChanged&&reveal);
  $('round-label').textContent=finished ? 'DUELO ENCERRADO' : 'RODADA '+String(match.round).padStart(2,'0')+' / '+state.rules.rounds;
  $('level').textContent=finished ? 'RESULTADO' : difficulties[match.level-1].toLocaleUpperCase('pt-BR')+' · SIMULADO P2';
  $('duel').classList.toggle('response-window',responseWindow);
  $('clock').setAttribute('aria-label',responseWindow ? 'Tempo para a segunda resposta' : 'Tempo da rodada');
  $('quiz-heading').textContent=finished ? outcome(match) : 'Desafio químico';
  $('clock').hidden=finished;
  $('round-progress').hidden=finished;
  const remaining=state.rules.rounds-match.round;
  const remainingLabel=remaining===0 ? 'Última rodada' : remaining===1 ? '1 rodada após esta' : 'Até '+remaining+' rodadas após esta';
  $('round-remaining').hidden=finished;
  if($('round-remaining').textContent!==remainingLabel) $('round-remaining').textContent=remainingLabel;
  $('round-progress').max=state.rules.rounds;
  $('round-progress').value=match.round;
  const opponentOnline=match.connections?.[1-match.side];
  $('connection-note').hidden=finished || connected&&opponentOnline;
  $('connection-note').textContent=!connected ? 'Conexão interrompida. Tentando reconectar…' : 'Conexão do oponente instável. Aguardando retorno.';
  $('replay').disabled=pending || !connected;
  $('question').hidden=finished;
  $('leave').hidden=finished;
  $('leave').disabled=pending || !connected || match.resultLocked;
  $('result-actions').hidden=!finished;
  $('battle-summary').hidden=!finished;
  $('arena-result').hidden=!reveal&&!finished;
  $('arena-result').classList.remove('special-hit');
  $('arena-result').classList.toggle('danger',reveal&&match.result.damaged===match.side);
  if(finished) {
    delete $('feedback').dataset.verdict;
    renderSummary(match);
    $('answers').replaceChildren();
    $('arena-result').textContent=outcome(match);
    $('feedback').textContent=(match.result?.finisher && match.reason==='score' ? chemists[match.result.finisher].finisher+' encerrou o duelo.' : '') || forfeitLabels[match.reason] ||
      (Math.min(...match.hp)===0 ? 'O duelo terminou por nocaute.' : 'O duelo chegou ao limite de rodadas.');
    return;
  }
  delete $('feedback').dataset.verdict;
  $('question').textContent=match.prompt;
  const buttons=match.options.map((option,index)=>{
    const button=make('button',undefined,'choice');
    button.type='button';
    button.append(make('span','ABCD'[index]),document.createTextNode(option));
    button.disabled=reveal || match.choice!==null || !connected || pending;
    if(match.choice===index) {
      button.classList.add('selected');
      button.setAttribute('aria-pressed','true');
    }
    if(reveal && match.correct===index) button.classList.add('correct');
    if(reveal && match.choice===index && match.correct!==index) button.classList.add('wrong');
    button.addEventListener('click',()=>respond(index));
    return button;
  });
  const focusedIndex=[...$('answers').children].indexOf(document.activeElement);
  $('answers').replaceChildren(...buttons);
  if(focusedIndex>=0 && !buttons[focusedIndex]?.disabled) buttons[focusedIndex].focus({preventScroll:true});
  if(reveal) {
    const result=match.result;
    let message='Nenhum acerto';
    const special=result.specials?.some(Boolean);
    const damage=result.damage ?? 25;
    if(result.finisher) message=chemists[result.finisher].finisher+' · NOCAUTE';
    else if(result.correct.every(Boolean)) message=special ? 'Especial esquivado!' : 'Esquiva dupla!';
    else if(result.damaged!==null) {
      const label=special ? 'Explosão roxa' : result.damaged===match.side ? 'Você sofreu um golpe' : 'Golpe certeiro';
      message=label+' · −'+damage+' PV';
    }
    $('arena-result').classList.toggle('special-hit',Boolean(special || result.finisher));
    $('arena-result').textContent=message;
    const verdict=result.correct[match.side] ? 'Correta · +1 ponto' : match.choice===null ? 'Sem resposta · 0 pontos' : 'Incorreta · 0 pontos';
    $('feedback').textContent=verdict+' · Gabarito '+ 'ABCD'[match.correct]+'.';
    $('feedback').dataset.verdict=result.correct[match.side] ? 'correct' : 'incorrect';
  } else if(match.choice!==null) {
    $('feedback').textContent='Resposta registrada. O oponente tem 15 segundos para responder.';
  } else {
    $('feedback').textContent=match.answered[1-match.side] ? 'O oponente respondeu. Você tem 15 segundos para responder.' : 'As respostas aparecem ao fim da rodada.';
  }
}

function outcome(match) {
  return match.winner===null ? 'Empate' : match.winner===match.side ? 'Vitória!' : 'Derrota';
}

function render() {
  if(!state?.authenticated) {
    document.body.dataset.screen=view==='study' ? 'study' : 'auth';
    $('eyebrow').textContent=view==='study' ? 'LABORATÓRIO' : 'CONTA';
    $('subtitle').textContent=view==='study' ? 'Revise conceitos com exemplos.' : 'Entre para duelar e manter seu histórico.';
    $('online').textContent=connected ? 'Visitante' : 'Sem conexão';
    $('online').classList.remove('connected');
    $('how').disabled=true;
    return;
  }
  const count=state?.online;
  $('online').textContent=connected ? count+' online' : 'Sem conexão';
  $('online').classList.toggle('connected',connected);
  if(view==='dashboard') renderDashboard();
  const match=state?.match?.id!==dismissed ? state?.match : null;
  const preparing=match?.phase==='countdown';
  const playing=Boolean(match && !preparing);
  const finished=match?.phase==='finished';
  const screen=finished ? 'result' : playing ? 'battle' : 'lobby';
  document.body.dataset.screen=view==='arena' ? screen : view;
  $('menu-tab').textContent=finished ? 'Resultado' : playing ? 'Arena' : 'Lobby';
  $('eyebrow').textContent=view==='study' || view==='training' ? 'LABORATÓRIO' : view==='dashboard' ? 'PAINEL' : view==='profile' ? 'PERFIL' : view==='history' ? 'HISTÓRICO' : view==='ranking' ? 'CLASSIFICAÇÃO' : finished ? 'DUELO ENCERRADO' : 'DUELO ONLINE / 1 × 1';
  $('subtitle').textContent=view==='study' ? 'Revise conceitos com exemplos e exercícios.' : view==='training' ? 'Pratique por assunto e revise no seu ritmo.' : view==='dashboard' ? 'Acesse seus duelos e atividades de estudo.' : view==='profile' ? 'Seu desempenho nos duelos concluídos.' : view==='history' ? 'Acompanhe seus duelos encerrados.' : view==='ranking' ? 'Confira os resultados dos duelos entre jogadores.' : finished ?
    'Confira seu desempenho e revise as questões.' : playing ?
      'Cada acerto vale um ponto. A vida decide o duelo.' : 'Escolha seu químico, fique pronto e desafie outro jogador.';
  $('lobby').hidden=playing;
  $('duel').hidden=!playing;
  $('room').hidden=playing;
  $('fighters').hidden=!playing;
  $('countdown').hidden=!preparing;
  $('preview-caption').hidden=Boolean(match);
  if(playing) {
    if(finished) playResultEffect(match);
    renderDuel(match);
    return;
  }
  $('duel').dataset.state='';
  lastBattle='';
  lastFighters='';
  deadline=preparing ? match.deadline : null;
  arena.clear();
  $('arena-result').hidden=true;
  const chosen=selectedChemist();
  if(preparing) showScene(match.arena,match.players.map(player=>player.chemist));
  else showScene('cristais',[chosen]);
  $('preview-caption').textContent=chemists[chosen].name;
  $('round-label').textContent=preparing ? 'PAREAMENTO CONFIRMADO' : 'PRÉVIA DO QUÍMICO';
  const queued=Boolean(state?.ready || preparing);
  $('player-name').disabled=queued || pending;
  $('lobby').querySelector('fieldset').disabled=queued || pending;
  $('ready').hidden=queued;
  $('ready').disabled=!connected || pending;
  $('cancel').hidden=!queued;
  $('cancel').disabled=pending || !connected;
  $('training-open').disabled=queued || pending;
  $('study-open').disabled=queued || pending;
  $('queue-note').textContent=preparing ? 'Os dois jogadores estão prontos.' : queued ?
    'Buscando outro jogador pronto…' : 'A partida começa quando dois jogadores estão prontos.';
  renderRoom(preparing ? match : null);
}

function updateClock() {
  if(!deadline) return;
  const estimatedNow=serverClock.now+(performance.now()-serverClock.at)/1000;
  const seconds=Math.max(0,Math.ceil(deadline-estimatedNow));
  if(!$('countdown').hidden) {
    const number=$('countdown-number');
    const label=seconds===0 ? 'Já!' : String(seconds);
    if(number.textContent!==label) {
      number.textContent=label;
      number.getAnimations().forEach(animation=>animation.cancel());
      if(!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        number.animate([{opacity:.4,transform:'scale(.95)'},{opacity:1,transform:'scale(1)'}],{duration:210});
      }
    }
    return;
  }
  $('clock').classList.toggle('urgent', seconds<=5 && state?.match?.phase==='question');
  const label='0:'+String(seconds).padStart(2,'0');
  if($('clock').textContent!==label) $('clock').textContent=label;
}

async function request(action,payload) {
  try {
    const options=payload ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)} : {};
    const response=await fetch('/api/'+action,{...options,signal:AbortSignal.timeout(5000)});
    if(response.status===401 && action!=='state') return request('state');
    if(!response.ok && response.status!==409) throw new Error('Falha HTTP '+response.status);
    const next=await response.json();
    if(!next.authenticated) {
      const expired=state?.authenticated;
      state=next;
      connected=true;
      if(expired) {
        $('profile-content').hidden=true;
        $('profile-account').textContent='';
        $('profile-topic-rows').replaceChildren();
        if($('history-detail').open) $('history-detail').close();
        if($('instructions').open) $('instructions').close();
        historyLoad?.abort();
        rankingLoad?.abort();
        $('ranking-list').replaceChildren();
        renderRankingPodium([],[]);
        $('ranking-period').value='all';
        clearRankingSearch();
        $('ranking-own').hidden=$('ranking-find-own').hidden=true;
        $('ranking-own-list').replaceChildren();
        $('ranking-find-own').onclick=null;
        practice.clear();
        study.clear();
        $('history-list').replaceChildren();
        $('history-topics').replaceChildren();
        $('history-filter').value='';
        clearHistorySearch();
        $('dashboard-recent').replaceChildren();
        $('dashboard-topics').replaceChildren();
        dashboardProgressLoad?.abort();
        $('dashboard-progress').hidden=true;
        lastDashboard='';
      }
      if(expired || view!=='study') setView('auth');
      if(expired) $('auth-feedback').textContent='Sua sessão terminou. Entre novamente para continuar.';
      updateAuthForm();
      return;
    }
    const newAccount=state?.account?.id!==next.account.id;
    if(newAccount) {
      renderSettings(next.rules);
      document.querySelector('[name=chemist][value="'+next.profile.chemist+'"]').checked=true;
    }
    $('player-name').value=next.profile.name;
    const oldMatch=state?.match?.id;
    state=next;
    serverClock={now:state.now,at:performance.now()};
    connected=true;
    $('profile-tab').disabled=false;
    if(action!=='state' || $('error').dataset.connection==='true') {
      sayError(state.error);
      $('error').dataset.connection='false';
    }
    if(newAccount) setView('dashboard');
    if(state.match?.id && state.match.id!==oldMatch && state.match.phase!=='finished' && view!=='arena') setView('arena');
  } catch {
    connected=false;
    $('error').dataset.connection='true';
    sayError('Conexão interrompida. Tentando reconectar…');
    if(!state?.authenticated) $('auth-feedback').textContent='Conexão interrompida. Tentando reconectar…';
  }
  render();
  updateClock();
}

async function poll() {
  if(resetToken || inFlight || pending || (connected && state?.authenticated===false)) return;
  inFlight=request('state');
  try { await inFlight; } finally { inFlight=null; }
}

async function action(name,payload) {
  if(pending || !connected) return;
  pending=true;
  render();
  try {
    if(inFlight) await inFlight;
    await request(name,payload);
  } finally {
    pending=false;
    render();
  }
}

const authFields={name:'auth-name',email:'auth-email',password:'auth-password',confirmation:'auth-confirm'};

function setAuthFieldError(field,message='') {
  const id=authFields[field];
  if(!id) return;
  const input=$(id);
  const hint=$(id+'-error');
  if(message) input.setAttribute('aria-invalid','true');
  else input.removeAttribute('aria-invalid');
  hint.textContent=message;
  hint.hidden=!message;
}

function showAuthFieldErrors(errors={}) {
  Object.keys(authFields).forEach(field=>setAuthFieldError(field,errors[field]));
  const first=Object.keys(authFields).find(field=>errors[field]);
  if(first) $(authFields[first]).focus();
}

function registrationErrors() {
  const errors={};
  const name=$('auth-name').value.trim();
  const email=$('auth-email').value.trim();
  const password=$('auth-password').value;
  const confirmation=$('auth-confirm').value;
  const bytes=value=>new TextEncoder().encode(value).length;
  if([...name].length<2 || [...name].length>24 || /[\p{C}\p{Z}]/u.test(name.replaceAll(' ',''))) {
    errors.name='Informe um nome de exibição de 2 a 24 caracteres.';
  }
  if(!/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u.test(email) || bytes(email)>254) {
    errors.email='Informe um e-mail válido, como nome@exemplo.com.';
  }
  if([...password].length<12 || bytes(password)>256) {
    errors.password='Use uma senha com pelo menos 12 caracteres e até 256 bytes.';
  }
  if(!confirmation) errors.confirmation='Confirme sua senha.';
  else if(confirmation!==password) errors.confirmation='As senhas não coincidem.';
  return errors;
}

let authMode='login';
let recoveryMode;
let resetToken=new URLSearchParams(location.hash.slice(1)).get('redefinir');
if(resetToken!==null) history.replaceState(null,'',location.pathname+location.search);

function switchRecovery(mode) {
  recoveryMode=mode;
  $('auth-form').hidden=Boolean(mode);
  $('auth-forgot-form').hidden=mode!=='forgot';
  $('auth-reset-form').hidden=mode!=='reset';
  $('auth-links').hidden=Boolean(mode);
  $('auth-recovery-back').hidden=!mode;
  if(mode==='forgot') {
    $('auth-title').textContent='Recuperar senha';
    $('auth-recovery-email').value=$('auth-email').value;
    $('auth-recovery-email').focus();
  } else if(mode==='reset') {
    $('auth-title').textContent='Redefinir senha';
    $('auth-new-password').focus();
  } else {
    updateAuthForm();
    $('auth-email').focus();
  }
}

async function submitRecovery(event, mode, payload) {
  event.preventDefault();
  if(pending) return;
  pending=true;
  const submit=event.submitter || event.currentTarget.querySelector('button');
  submit.disabled=$('auth-recovery-back').disabled=true;
  const feedback=$('auth-feedback');
  feedback.textContent='Enviando…';
  try {
    const response=await fetch('/api/auth/'+mode,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
      signal:AbortSignal.timeout(10000),
    });
    const result=await response.json();
    if(response.ok) {
      event.target.reset();
      resetToken=null;
      switchRecovery(null);
    }
    feedback.textContent=result.message || result.error;
  } catch {
    feedback.textContent='Não foi possível concluir. Tente novamente.';
  } finally {
    pending=false;
    submit.disabled=$('auth-recovery-back').disabled=false;
  }
}

$('auth-recover').addEventListener('click',()=>{
  $('auth-feedback').textContent='';
  switchRecovery('forgot');
});
$('auth-recovery-back').addEventListener('click',()=>{
  resetToken=null;
  $('auth-reset-form').reset();
  $('auth-feedback').textContent='';
  switchRecovery(null);
});
$('auth-forgot-form').addEventListener('submit',event=>submitRecovery(event,'forgot',{email:$('auth-recovery-email').value}));
$('auth-reset-form').addEventListener('submit',event=>submitRecovery(event,'reset',{
  token:resetToken,password:$('auth-new-password').value,confirmation:$('auth-new-confirm').value,
}));

function updateAuthForm() {
  if(recoveryMode) return;
  const register=authMode==='register';
  $('auth-form').noValidate=register;
  $('auth-title').textContent=register ? 'Criar conta' : 'Entrar na Arena';
  $('auth-name-row').hidden=!register;
  $('auth-confirm-row').hidden=!register;
  $('auth-name').required=register;
  $('auth-confirm').required=register;
  $('auth-password').minLength=register ? 12 : 0;
  $('auth-password').autocomplete=register ? 'new-password' : 'current-password';
  $('auth-claim-row').hidden=!register || !state?.legacyAvailable;
  $('auth-submit').textContent=register ? 'Criar conta' : 'Entrar';
  $('auth-mode').textContent=register ? 'Já tenho conta' : 'Criar conta';
  $('auth-recover').hidden=register;
}

async function authAction(mode,payload) {
  if(pending) return;
  pending=true;
  $('auth-submit').disabled=true;
  $('logout').disabled=true;
  try {
    if(inFlight) await inFlight;
    const response=await fetch('/api/auth/'+mode,{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(payload),signal:AbortSignal.timeout(10000),
    });
    const result=await response.json();
    if(!response.ok) {
      if(mode==='register') showAuthFieldErrors(result.fieldErrors);
      $('auth-feedback').textContent=result.error || 'Não foi possível continuar.';
      return;
    }
    $('auth-form').reset();
    showAuthFieldErrors();
    $('auth-password').type='password';
    $('auth-toggle-password').textContent='Mostrar senha';
    $('auth-toggle-password').setAttribute('aria-pressed','false');
    authMode='login';
    $('auth-feedback').textContent='';
    await request('state');
    if(mode==='logout' && !state?.authenticated) $('auth-feedback').textContent='Sessão encerrada.';
  } catch {
    const message='Não foi possível concluir a operação. Tente novamente.';
    if(mode==='logout') sayError(message);
    else $('auth-feedback').textContent=message;
  } finally {
    pending=false;
    $('auth-submit').disabled=false;
    $('logout').disabled=false;
    render();
  }
}

$('auth-mode').addEventListener('click',()=>{
  authMode=authMode==='login' ? 'register' : 'login';
  showAuthFieldErrors();
  $('auth-feedback').textContent='';
  updateAuthForm();
});
$('auth-toggle-password').addEventListener('click',()=>{
  const shown=$('auth-password').type==='password';
  $('auth-password').type=shown ? 'text' : 'password';
  $('auth-toggle-password').textContent=shown ? 'Ocultar senha' : 'Mostrar senha';
  $('auth-toggle-password').setAttribute('aria-pressed',String(shown));
});
for(const [field,id] of Object.entries(authFields)) {
  $(id).addEventListener('input',()=>{
    if(authMode!=='register') return;
    const errors=registrationErrors();
    if($(id).hasAttribute('aria-invalid')) setAuthFieldError(field,errors[field]);
    if(field==='password' && $('auth-confirm').hasAttribute('aria-invalid')) {
      setAuthFieldError('confirmation',errors.confirmation);
    }
    if(!Object.values(authFields).some(input=>$(input).hasAttribute('aria-invalid'))) {
      $('auth-feedback').textContent='';
    }
  });
}

$('auth-form').addEventListener('submit',event=>{
  event.preventDefault();
  if(pending) return;
  $('auth-feedback').textContent='';
  if(authMode==='register') {
    const errors=registrationErrors();
    showAuthFieldErrors(errors);
    if(Object.keys(errors).length) {
      $('auth-feedback').textContent='Revise os campos indicados.';
      return;
    }
  }
  authAction(authMode,{
    name:$('auth-name').value,email:$('auth-email').value,password:$('auth-password').value,
    confirmation:$('auth-confirm').value,claimLegacy:!$('auth-claim-row').hidden && $('auth-claim').checked,
  });
});
$('logout').addEventListener('click',()=>authAction('logout',{}));
$('guest-study').addEventListener('click',()=>study.open());

$('lobby').addEventListener('submit',event=>{
  event.preventDefault();
  action('ready',{name:$('player-name').value,chemist:selectedChemist()});
});
$('cancel').addEventListener('click',()=>action('cancel',{}));
$('leave').addEventListener('click',()=>{
  if(state?.match && confirm('Desistir do duelo conta como derrota. Deseja sair?')) action('leave',{id:state.match.id});
});
function dismissResult() {
  dismissed=state?.match?.id;
  try { sessionStorage.setItem('reacao-dismissed',dismissed); } catch {}
  setView('arena');
}

$('back').addEventListener('click',()=>{
  dismissResult();
  $('ready').focus();
});
$('replay').addEventListener('click',async ()=>{
  if(state?.match?.phase!=='finished') return;
  const previous=state.match;
  const {name,chemist}=previous.players[previous.side];
  await action('ready',{name,chemist});
  if(state?.ready || (state?.match?.id && state.match.id!==previous.id)) {
    dismissed=previous.id;
    try { sessionStorage.setItem('reacao-dismissed',dismissed); } catch {}
  }
});

function respond(choice) {
  const match=state?.match;
  if(match?.phase==='question' && match.choice===null) action('answer',{id:match.id,round:match.round,choice});
}

addEventListener('keydown',event=>{
  const choice='1234'.indexOf(event.key);
  if(event.key.length===1 && choice!==-1 && view==='arena' && !$('duel').hidden &&
    !$('instructions').open && !['INPUT','TEXTAREA'].includes(event.target.tagName) && !event.repeat) respond(choice);
});

if(resetToken) switchRecovery('reset');
setInterval(poll,850);
setInterval(updateClock,200);
poll();
