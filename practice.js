'use strict';

const practice = (() => {
  const form=$('training-form');
  const modeSelect=$('training-mode');
  const topicSelect=$('training-topic');
  const difficultySelect=$('training-difficulty');
  const status=$('training-status');
  const retry=$('training-retry');
  const next=$('training-next');
  const redo=$('training-redo');
  const pending=$('training-pending');
  const resume=$('training-resume');
  const historyMode=$('training-history-mode');
  const historyStatus=$('training-history-status');
  const historyPrev=$('training-history-prev');
  const historyNext=$('training-history-next');
  const historyRetry=$('training-history-retry');
  const historyBack=$('training-history-back');
  let historyPage=1, historyLoad, hasHistory=false;
  let run, version=0, retryAction;

  difficultySelect.append(...difficulties.map((level,index)=>new Option(level,String(index))));

  function renderMode() {
    const exam=modeSelect.value==='exam';
    topicSelect.disabled=$('training-topic-field').hidden=exam;
    $('training-exam-note').hidden=!exam;
    $('training-start').textContent=exam ? 'Começar simulado' : 'Começar treino';
  }

  function message(text='', action) {
    status.textContent=text;
    retryAction=action;
    retry.hidden=!action;
  }

  function clear() {
    version++;
    run=null;
    form.hidden=pending.hidden=true;
    resume.disabled=false;
    resume.onclick=null;
    $('training-replace-note').hidden=true;
    $('training-round').hidden=true;
    $('training-result').hidden=true;
    $('training-history').hidden=true;
    hasHistory=false;
    historyMode.value='';
    historyRetry.hidden=historyBack.hidden=true;
    historyBack.onclick=null;
    $('training-history-list').replaceChildren();
    $('training-reset').hidden=true;
    $('training-total').textContent='';
    $('training-mistakes').replaceChildren();
    message();
  }

  async function send(action='', payload) {
    const options=payload ? {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
    } : {};
    const response=await fetch('/api/training'+action,{...options,signal:AbortSignal.timeout(5000)});
    const data=await response.json();
    if(!response.ok) {
      if(response.status===401) await poll();
      throw Object.assign(new Error(data.error),{status:response.status});
    }
    return data;
  }

  async function setup(topic=topicSelect.value,{focusHistory=false}={}) {
    clear();
    const current=version;
    message('Carregando treino…');
    try {
      const {topics,progress,recent,active}=await send();
      if(current!==version) return;
      topicSelect.replaceChildren(...topics.map(name=>new Option(name,name)));
      if(topics.includes(topic)) topicSelect.value=topic;
      showTotals(progress);
      hasHistory=focusHistory || progress.attempts>0;
      $('training-history').hidden=!hasHistory;
      renderHistory(recent,1,progress.attempts>recent.length);
      renderMode();
      if(active) {
        $('training-pending-summary').textContent=(active.topic || 'Simulado')+' · '+difficulties[active.difficulty]+
          ' · Questão '+(active.question.index+1)+' de '+active.total;
        pending.hidden=false;
        resume.onclick=()=>resumeAttempt(active.id);
        $('training-replace-note').hidden=false;
      } else {
        form.hidden=false;
      }
      message();
      if(focusHistory && !progress.attempts) historyStatus.textContent='Seus treinos concluídos aparecerão aqui.';
      if(view==='training' && focusHistory) $('training-history-title').focus();
      else if(view==='training' && active) resume.focus();
      else if(view==='training') (topicSelect.disabled ? modeSelect : topicSelect).focus();
    } catch(error) {
      if(current!==version) return;
      message(error.status ? error.message : 'Não foi possível carregar o treino.',()=>setup(topic,{focusHistory}));
    }
  }

  function showTotals({attempts,hits,questions}) {
    $('training-total').textContent=attempts
      ? attempts+(attempts===1 ? ' treino concluído' : ' treinos concluídos')+' · '+hits+' de '+questions+' acertos'
      : 'Seus treinos concluídos aparecerão aqui.';
  }

  function renderHistory(recent,page,hasNext) {
    historyPage=page;
    historyPrev.disabled=page===1;
    historyNext.disabled=!hasNext;
    historyStatus.textContent=recent.length ? 'Página '+page : 'Nenhuma tentativa neste filtro.';
    $('training-history-list').replaceChildren(...recent.map(item=>{
      const name=item.topic || 'Simulado';
      const date=new Date(item.finished*1000).toLocaleDateString('pt-BR');
      const info=make('span',name+' · '+difficulties[item.difficulty]);
      info.append(make('small',item.hits+' de '+item.total+' acertos · '+date));
      const button=make('button','Ver resultado','link-button');
      button.type='button';
      button.setAttribute('aria-label','Ver resultado de '+name+' em '+date);
      button.addEventListener('click',()=>openResult(item.id,button));
      const row=make('li');
      row.append(info,button);
      return row;
    }));
  }

  async function loadHistory(page) {
    const load=Symbol();
    historyLoad=load;
    const current=version;
    historyPage=page;
    historyPrev.disabled=historyNext.disabled=true;
    historyRetry.hidden=true;
    message();
    historyStatus.textContent='Carregando histórico…';
    $('training-history-list').replaceChildren();
    try {
      const query=new URLSearchParams({page,mode:historyMode.value});
      const {items,hasNext}=await send('/history?'+query);
      if(current===version && historyLoad===load) renderHistory(items,page,hasNext);
    } catch(error) {
      if(current!==version || historyLoad!==load) return;
      historyStatus.textContent=error.status ? error.message : 'Não foi possível carregar o histórico.';
      historyPrev.disabled=page===1;
      historyRetry.hidden=false;
    }
  }

  async function openResult(id,button) {
    const current=++version;
    const load=historyLoad;
    button.disabled=true;
    message('Carregando resultado…');
    try {
      const result=await send('/results/'+encodeURIComponent(id));
      if(current!==version || historyLoad!==load) return;
      const formWasHidden=form.hidden;
      const pendingWasHidden=pending.hidden;
      form.hidden=pending.hidden=$('training-history').hidden=true;
      message();
      showResult(result,id);
      historyBack.textContent='Voltar ao histórico';
      historyBack.onclick=()=>{
        version++;
        $('training-result').hidden=$('training-reset').hidden=historyBack.hidden=true;
        form.hidden=formWasHidden;
        pending.hidden=pendingWasHidden;
        resume.disabled=false;
        $('training-history').hidden=false;
        message();
        button.focus();
      };
    } catch(error) {
      if(current!==version || historyLoad!==load) return;
      message(error.status ? error.message : 'Não foi possível carregar o resultado.',()=>openResult(id,button));
    } finally {
      button.disabled=false;
    }
  }

  function showQuestion(question) {
    const {index,prompt,options}=question;
    $('training-progress').textContent='Questão '+(index+1)+' de '+run.total;
    $('training-question').textContent=prompt;
    $('training-feedback').textContent='';
    delete $('training-feedback').dataset.verdict;
    next.hidden=true;
    const buttons=options.map((option,choice)=>{
      const button=make('button',undefined,'choice');
      button.type='button';
      button.append(make('span','ABCD'[choice]),document.createTextNode(option));
      button.addEventListener('click',()=>answer(choice));
      return button;
    });

    async function answer(choice) {
      const current=version;
      buttons.forEach(button=>button.disabled=true);
      message('Conferindo resposta…');
      try {
        const data=await send('/answer',{id:run.id,index,choice});
        if(!data.next) refreshDashboardProgress();
        if(current!==version) return;
        message();
        buttons[choice].classList.add('selected');
        if(data.correct!==undefined) {
          const correct=options[data.correct];
          const hit=choice===data.correct;
          if(!hit) buttons[choice].classList.add('wrong');
          buttons[data.correct].classList.add('correct');
          $('training-feedback').textContent=(hit ? 'Correta. ' : 'Incorreta. Resposta correta: '+correct+'. ')+data.explanation;
          $('training-feedback').dataset.verdict=hit ? 'correct' : 'incorrect';
        } else {
          $('training-feedback').textContent='Resposta registrada.';
        }
        next.textContent=data.next ? 'Próxima questão' : 'Ver resultado';
        next.onclick=()=>data.next ? showQuestion(data.next) : showResult(data,run.id);
        next.hidden=false;
        if(view==='training') next.focus({preventScroll:true});
      } catch(error) {
        if(current!==version) return;
        const retryAnswer=error.status && error.status<500 ? undefined : ()=>answer(choice);
        message(error.status ? error.message : 'Não foi possível confirmar a resposta.',retryAnswer);
        if(retryAnswer && view==='training') retry.focus();
      }
    }

    $('training-answers').replaceChildren(...buttons);
    if(view==='training') $('training-question').focus({preventScroll:true});
  }

  function beginAttempt(data) {
    form.hidden=pending.hidden=$('training-history').hidden=$('training-result').hidden=true;
    message();
    run={id:data.id,total:data.total};
    $('training-round').hidden=false;
    $('training-reset').hidden=false;
    showQuestion(data.question);
  }

  async function resumeAttempt(id) {
    const current=++version;
    resume.disabled=true;
    message('Carregando atividade…');
    try {
      const {active}=await send();
      if(current!==version) return;
      if(active?.id===id) {
        beginAttempt(active);
      } else {
        await setup();
      }
    } catch(error) {
      if(current!==version) return;
      message(error.status ? error.message : 'Não foi possível retomar a atividade.',()=>resumeAttempt(id));
    } finally {
      if(current===version) resume.disabled=false;
    }
  }

  async function startAttempt(payload) {
    const current=++version;
    const reviewing=payload.mode==='review';
    form.hidden=pending.hidden=$('training-history').hidden=$('training-result').hidden=true;
    message(reviewing ? 'Preparando revisão…' : 'Preparando treino…');
    try {
      const data=await send('/start',payload);
      if(current!==version) return;
      beginAttempt(data);
    } catch(error) {
      if(current!==version) return;
      if(reviewing) {
        $('training-result').hidden=false;
        if(view==='training') redo.focus();
      } else {
        form.hidden=false;
        $('training-history').hidden=!hasHistory;
        if(hasHistory) loadHistory(historyPage);
      }
      message(error.status ? error.message : 'Não foi possível começar o treino. Tente novamente.');
    }
  }

  form.addEventListener('submit',event=>{
    event.preventDefault();
    startAttempt({mode:modeSelect.value,topic:topicSelect.value,difficulty:Number(difficultySelect.value)});
  });

  async function showResult({score,total,mistakes},id) {
    const current=version;
    $('training-round').hidden=true;
    $('training-result').hidden=false;
    $('training-reset').hidden=false;
    historyBack.hidden=false;
    historyBack.textContent='Ver histórico';
    historyBack.onclick=openHistory;
    $('training-score').textContent=score+' de '+total+' acertos';
    $('training-review').open=false;
    $('training-review').hidden=redo.hidden=!mistakes.length;
    redo.onclick=()=>startAttempt({mode:'review',source:id});
    $('training-mistakes').replaceChildren(...mistakes.map(({prompt,correct,answer,explanation})=>{
      const item=make('li');
      item.append(make('strong',prompt),make('span','Sua resposta · '+answer),
        make('span','Correta · '+correct),make('p',explanation));
      return item;
    }));
    if(view==='training') $('training-score').focus({preventScroll:true});
    try {
      const {progress}=await send();
      if(current===version) showTotals(progress);
    } catch {
      if(current===version) $('training-total').textContent='';
    }
  }

  function open(topic) {
    if(topic) modeSelect.value='practice';
    setView('training');
    setup(topic);
  }

  function openHistory() {
    setView('training');
    setup(undefined,{focusHistory:true});
  }

  $('training-new').addEventListener('click',()=>{
    version++;
    pending.hidden=true;
    form.hidden=false;
    message();
    modeSelect.focus();
  });
  historyMode.addEventListener('change',()=>loadHistory(1));
  historyPrev.addEventListener('click',()=>loadHistory(historyPage-1));
  historyNext.addEventListener('click',()=>loadHistory(historyPage+1));
  historyRetry.addEventListener('click',()=>loadHistory(historyPage));
  modeSelect.addEventListener('change',renderMode);
  retry.addEventListener('click',()=>retryAction?.());
  $('training-reset').addEventListener('click',()=>setup());
  $('training-open').addEventListener('click',()=>open());
  $('training-back').addEventListener('click',()=>{
    setView('arena');
    $('training-open').focus();
  });
  return {open,openHistory,clear};
})();
