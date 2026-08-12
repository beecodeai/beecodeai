UPDATE `task_events`
SET `workflow_action` = 'rediscuss'
WHERE `workflow_action` = 'request-revision';
