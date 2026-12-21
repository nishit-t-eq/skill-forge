/*
 * The starter quiz engine: one question at a time, resumes where the learner left off, and reports
 * the score, completion and pass or fail to the player.
 */
(function () {
  'use strict';
  var quiz = window.SKILLFORGE_QUIZ;
  var Scorm = window.Scorm;
  var state = { index: 0, answers: {} };
  var $ = function (id) { return document.getElementById(id); };

  function save() {
    Scorm.set('cmi.location', String(state.index));
    Scorm.set('cmi.suspend_data', JSON.stringify(state));
    var answered = Object.keys(state.answers).length;
    Scorm.set('cmi.progress_measure', (answered / quiz.questions.length).toFixed(2));
  }

  function passingScaled() {
    var fromPlayer = parseFloat(Scorm.get('cmi.scaled_passing_score'));
    return isNaN(fromPlayer) ? quiz.passingScaled : fromPlayer;
  }

  function render() {
    var q = quiz.questions[state.index];
    $('status').hidden = true;
    $('result').hidden = true;
    $('question-form').hidden = false;
    $('question-text').textContent = q.text;
    var box = $('options');
    box.innerHTML = '';
    q.options.forEach(function (text, i) {
      var label = document.createElement('label');
      var input = document.createElement('input');
      input.type = 'radio';
      input.name = 'answer';
      input.value = String(i);
      input.checked = state.answers[q.id] === i;
      input.addEventListener('change', function () {
        state.answers[q.id] = i;
        save();
      });
      label.appendChild(input);
      label.appendChild(document.createTextNode(text));
      box.appendChild(label);
    });
    $('progress').textContent = 'Question ' + (state.index + 1) + ' of ' + quiz.questions.length;
    $('back').disabled = state.index === 0;
    $('next').textContent = state.index === quiz.questions.length - 1 ? 'Finish' : 'Next';
  }

  function finish() {
    var correct = 0;
    quiz.questions.forEach(function (q, n) {
      var given = state.answers[q.id];
      var right = given === q.correct;
      if (right) correct++;
      Scorm.set('cmi.interactions.' + n + '.id', q.id);
      Scorm.set('cmi.interactions.' + n + '.type', 'choice');
      Scorm.set('cmi.interactions.' + n + '.learner_response', given == null ? '' : String(given));
      Scorm.set('cmi.interactions.' + n + '.correct_responses.0.pattern', String(q.correct));
      Scorm.set('cmi.interactions.' + n + '.result', right ? 'correct' : 'incorrect');
    });
    var scaled = correct / quiz.questions.length;
    var passed = scaled >= passingScaled();
    Scorm.set('cmi.score.raw', correct);
    Scorm.set('cmi.score.min', 0);
    Scorm.set('cmi.score.max', quiz.questions.length);
    Scorm.set('cmi.score.scaled', scaled.toFixed(4));
    Scorm.set('cmi.completion_status', 'completed');
    Scorm.set('cmi.success_status', passed ? 'passed' : 'failed');
    Scorm.set('cmi.progress_measure', '1');
    Scorm.set('cmi.suspend_data', '');
    Scorm.commit();
    Scorm.finish('normal');
    $('question-form').hidden = true;
    $('result').hidden = false;
    $('result-title').textContent = passed ? 'Well done, you passed' : 'Not passed this time';
    $('result-text').textContent = 'You answered ' + correct + ' of ' + quiz.questions.length + ' questions correctly (' + Math.round(scaled * 100) + '%).' +
      (Scorm.connected ? ' Your result is saved.' : ' No player is connected, so nothing was saved.');
    $('result-title').setAttribute('tabindex', '-1');
    $('result-title').focus();
  }

  $('question-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var q = quiz.questions[state.index];
    if (state.answers[q.id] == null) {
      $('progress').textContent = 'Choose an answer to continue.';
      return;
    }
    if (state.index === quiz.questions.length - 1) return finish();
    state.index++;
    save();
    Scorm.commit();
    render();
  });
  $('back').addEventListener('click', function () {
    if (state.index > 0) state.index--;
    save();
    render();
  });

  window.addEventListener('load', function () {
    document.title = quiz.title;
    $('course-title').textContent = quiz.title;
    Scorm.init();
    var mode = Scorm.get('cmi.mode');
    if (Scorm.get('cmi.entry') === 'resume') {
      try {
        var saved = JSON.parse(Scorm.get('cmi.suspend_data') || '{}');
        if (saved && saved.answers) state = { index: Math.min(saved.index || 0, quiz.questions.length - 1), answers: saved.answers };
      } catch (e) { /* start again */ }
    }
    if (mode === 'review') {
      $('status').textContent = 'You have finished this course. This is a review: answers are not saved.';
      $('status').hidden = false;
    } else if (Scorm.connected) {
      Scorm.set('cmi.completion_status', 'incomplete');
    }
    render();
  });
})();
