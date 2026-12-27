-- OpenCode 2.6.7, first turn against a fake model. IDs shortened for the fixture.
CREATE TABLE `session_part` (
  `message_id` text NOT NULL,
  `session_id` text NOT NULL,
  `ordinal` integer NOT NULL,
  `type` text NOT NULL,
  `call_id` text,
  `time_created` integer NOT NULL,
  `time_updated` integer NOT NULL,
  `data` text NOT NULL,
  CONSTRAINT `session_part_pk` PRIMARY KEY(`message_id`, `ordinal`),
  CONSTRAINT `fk_session_part_message_id_session_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `session_message`(`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_session_part_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
);
CREATE INDEX `session_part_session_message_idx` ON `session_part` (`session_id`,`message_id`,`ordinal`);
INSERT INTO session_message VALUES ('m4', 'recording', 'user', 4, 1798244443074, 1798244443075, '{"time":{"created":1798244443074},"text":"FORM_1","files":[],"agents":[]}');
INSERT INTO session_message VALUES ('m7', 'recording', 'assistant', 7, 1798244443103, 1798244444335, '{"time":{"created":1798244443103,"firstToken":1798244443172,"streamed":1798244443184,"completed":1798244444333},"agent":"build","model":{"id":"fake","providerID":"lab","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":5,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES ('m15', 'recording', 'assistant', 15, 1798244444385, 1798244444434, '{"time":{"created":1798244444385,"firstToken":1798244444416,"streamed":1798244444429,"completed":1798244444433},"agent":"build","model":{"id":"fake","providerID":"lab","variant":"default"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":5,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_part VALUES ('m7', 'recording', 0, 'tool', 'call_3a44721de7b5', 1798244443174, 1798244444322, '{"type":"tool","id":"call_3a44721de7b5","name":"question","executed":false,"state":{"status":"completed","input":{"questions":[{"question":"Which color 1?","header":"Color","options":[{"label":"Red1","description":"r"},{"label":"Blue1","description":"b"}]}]},"content":[{"type":"text","text":"User has answered your questions: \"Which color 1?\"=\"Red1\". You can now continue with the user''s answers in mind."}],"metadata":{"answers":[["Red1"]],"truncated":false}},"time":{"created":1798244443174,"ran":1798244443181,"completed":1798244444322}}');
INSERT INTO session_part VALUES ('m15', 'recording', 0, 'text', NULL, 1798244444420, 1798244444426, '{"type":"text","text":"thanks"}');
