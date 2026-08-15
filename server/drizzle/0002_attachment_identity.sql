ALTER TABLE attachments RENAME TO attachments_v0;
CREATE TABLE attachments (
 id TEXT PRIMARY KEY, taskId TEXT, filename TEXT NOT NULL, extension TEXT NOT NULL,
 mediaType TEXT NOT NULL, sizeBytes INTEGER NOT NULL CHECK(sizeBytes >= 0), createdAt INTEGER NOT NULL
);
INSERT INTO attachments(id,taskId,filename,extension,mediaType,sizeBytes,createdAt)
SELECT substr(contentRef,10,36),taskId,filename,substr(contentRef,47),mediaType,sizeBytes,createdAt
FROM attachments_v0;
DROP TABLE attachments_v0;
