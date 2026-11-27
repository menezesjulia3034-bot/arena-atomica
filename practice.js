'use strict';

const practice = (() => {
  const form=$('training-form');
  const topicSelect=$('training-topic');
  const difficultySelect=$('training-difficulty');
  const status=$('training-status');
  const retry=$('training-retry');
  const next=$('training-next');
  let run, version=0, retryAction;

  difficultySelect.append(...difficulties.map((level,index)=>new Option(level,String(index))));

  function message(text='', action) {
    status.textContent=text;
    retryAction=action;
    retry.hidden=!action;
  }

  function clear() {
    version++;
    run=null;
    form.hidden=true;
    $('training-round').hidden=true;
    $('training-result').hidden=true;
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

  async function setup(topic=topicSelect.value) {
    clear();
    const current=version;
    message('Carregando treino…');
    try {
      const {topics,progress}=await send();
      if(current!==version) return;
      topicSelect.replaceChildren(...topics.map(name=>new Option(name,name)));
      if(topics.includes(topic)) topicSelect.value=topic;
      showTotals(progress);
      form.hidden=false;
      message();
      if(view==='training') topicSelect.focus();
    } catch(error) {
      if(current!==version) return;
      message(error.status ? error.message : 'Não foi possível carregar o treino.',()=>setup(topic));
    }
  }

  function showTotals({attempts,hits,questions}) {
    $('training-total').textContent=attempts
      ? attempts+(attempts===1 ? ' treino concluído' : ' treinos concluídos')+' · '+hits+' de '+questions+' acertos'
      : 'Seus treinos concluídos aparecerão aqui.';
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
        if(current!==version) return;
        message();
        const correct=options[data.correct];
        const hit=choice===data.correct;
        if(!hit) run.missed.push({prompt,correct,answer:options[choice],explanation:data.explanation});
        buttons[choice].classList.add('selected');
        if(!hit) buttons[choice].classList.add('wrong');
        buttons[data.correct].classList.add('correct');
        $('training-feedback').textContent=(hit ? 'Correta. ' : 'Incorreta. Resposta correta: '+correct+'. ')+data.explanation;
        $('training-feedback').dataset.verdict=hit ? 'correct' : 'incorrect';
        next.textContent=data.next ? 'Próxima questão' : 'Ver resultado';
        next.onclick=()=>data.next ? showQuestion(data.next) : showResult(data.score);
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

  form.addEventListener('submit',async event=>{
    event.preventDefault();
    const payload={topic:topicSelect.value,difficulty:Number(difficultySelect.value)};
    const current=++version;
    form.hidden=true;
    message('Preparando treino…');
    try {
      const data=await send('/start',payload);
      if(current!==version) return;
      message();
      run={id:data.id,total:data.total,missed:[]};
      $('training-round').hidden=false;
      $('training-reset').hidden=false;
      showQuestion(data.question);
    } catch(error) {
      if(current!==version) return;
      form.hidden=false;
      message(error.status ? error.message : 'Não foi possível começar o treino. Tente novamente.');
    }
  });

  async function showResult(score) {
    const current=version;
    $('training-round').hidden=true;
    $('training-result').hidden=false;
    $('training-score').textContent=score+' de '+run.total+' acertos';
    $('training-review').open=false;
    $('training-review').hidden=!run.missed.length;
    $('training-mistakes').replaceChildren(...run.missed.map(({prompt,correct,answer,explanation})=>{
      const item=make('li');
      item.append(make('strong',prompt),make('span','Sua resposta · '+answer),
        make('span','Correta · '+correct),make('p',explanation));
      return item;
    }));
    $('training-score').focus({preventScroll:true});
    try {
      const {progress}=await send();
      if(current===version) showTotals(progress);
    } catch {
      if(current===version) $('training-total').textContent='';
    }
  }

  function open(topic) {
    setView('training');
    setup(topic);
  }

  retry.addEventListener('click',()=>retryAction?.());
  $('training-reset').addEventListener('click',()=>setup());
  $('training-open').addEventListener('click',()=>open());
  $('training-back').addEventListener('click',()=>{
    setView('arena');
    $('training-open').focus();
  });
  return {open,clear};
})();
