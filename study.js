'use strict';

const study = (() => {
  const select=$('study-topic');
  const toggle=$('study-complete');
  const next=$('study-next');
  const status=$('study-status');
  const retry=$('study-retry');
  let lessons, practiceTopics, completed, retryAction, saveRequest;
  let version=0, saving=false;

  function message(text='', action) {
    status.textContent=text;
    retryAction=action;
    retry.hidden=!action;
  }

  function clear() {
    version++;
    lessons=null;
    saving=false;
    select.disabled=true;
    select.replaceChildren();
    $('study-lesson').hidden=true;
    $('study-progress').hidden=true;
    $('study-practice').hidden=true;
    toggle.hidden=next.hidden=true;
    message();
  }

  function nextPending() {
    const topics=Object.keys(lessons);
    const current=select.selectedIndex;
    return [...topics.slice(current+1),...topics.slice(0,current)].find(topic=>!completed.has(topic));
  }

  function renderLesson() {
    const topic=select.value;
    const lesson=lessons[topic];
    const done=completed.has(topic);
    const signedIn=Boolean(state?.authenticated);
    $('study-lesson').hidden=false;
    $('study-concept').textContent=lesson.concept;
    $('study-example').textContent=lesson.example;
    $('study-takeaway').textContent=lesson.takeaway;
    const practiceTopic=lesson.practiceTopic || topic;
    const practiceButton=$('study-practice');
    practiceButton.hidden=!signedIn || !practiceTopics.has(practiceTopic);
    practiceButton.textContent=practiceTopic===topic ? 'Praticar este assunto' : 'Praticar '+practiceTopic.toLocaleLowerCase('pt-BR');
    const progress=$('study-progress');
    progress.hidden=!signedIn;
    progress.textContent=completed.size+' de '+Object.keys(lessons).length+' aulas concluídas';
    for(const option of select.options) {
      option.textContent=option.value+(completed.has(option.value) ? ' · Concluída' : '');
    }
    next.hidden=!signedIn || !nextPending();
    toggle.hidden=!signedIn;
    toggle.disabled=saving;
    toggle.textContent=done ? 'Desmarcar conclusão' : 'Marcar como concluída';
  }

  async function open(topic=select.value, resume=false) {
    clear();
    setView('study');
    const current=version;
    message('Carregando aulas…');
    try {
      await saveRequest?.catch(()=>{});
      if(current!==version) return;
      const response=await fetch('/api/study',{signal:AbortSignal.timeout(5000)});
      if(!response.ok) throw new Error();
      const data=await response.json();
      if(current!==version) return;
      lessons=data.lessons;
      practiceTopics=new Set(data.practiceTopics);
      completed=new Set(data.completed);
      select.replaceChildren(...Object.keys(lessons).map(name=>new Option(name,name)));
      const firstPending=resume ? Object.keys(lessons).find(name=>!completed.has(name)) : undefined;
      const target=firstPending || topic;
      if(Object.hasOwn(lessons,target)) select.value=target;
      select.disabled=false;
      renderLesson();
      message();
      if(view==='study') select.focus();
    } catch {
      if(current===version) message('Não foi possível carregar as aulas.',()=>open(topic,resume));
    }
  }

  async function save(topic, done) {
    if(saving || !state?.authenticated) return;
    const current=version;
    saving=true;
    toggle.disabled=true;
    message('Salvando progresso…');
    const request=fetch('/api/study',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({topic,completed:done}),signal:AbortSignal.timeout(5000),
    });
    saveRequest=request;
    try {
      const response=await request;
      if(response.status===401) await poll();
      if(!response.ok) throw new Error();
      refreshDashboardProgress();
      if(current!==version) return;
      if(done) completed.add(topic);
      else completed.delete(topic);
      message(topic+(done ? ' marcada como concluída.' : ' desmarcada.'));
    } catch {
      if(current===version) message('Não foi possível confirmar o progresso.',()=>save(topic,done));
    } finally {
      if(saveRequest===request) saveRequest=null;
      if(current===version) {
        saving=false;
        renderLesson();
      }
    }
  }

  select.addEventListener('change',()=>{
    message();
    renderLesson();
  });
  next.addEventListener('click',()=>{
    const pending=nextPending();
    if(!pending) return;
    select.value=pending;
    message();
    renderLesson();
    select.focus();
  });
  toggle.addEventListener('click',()=>save(select.value,!completed.has(select.value)));
  retry.addEventListener('click',()=>retryAction?.());
  $('study-open').addEventListener('click',()=>open());
  $('study-practice').addEventListener('click',()=>practice.open(lessons[select.value].practiceTopic || select.value));
  $('study-back').addEventListener('click',()=>setView('arena'));
  return {open,clear,resume:()=>open(undefined,true)};
})();
