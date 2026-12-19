-- Synthetic data pinned to 20261218222950_add_skipped_error_document_state.
-- The BUILDING generation from the 0_init fixture gains a document the build
-- skipped (unparseable source): it is accounted with zero retained windows.
INSERT INTO generation_document ("generationId",path,"blobSha","contentHash","originalWindowCount","retainedWindowCount",state) VALUES
 (repeat('b',24),'skipped-error.md',repeat('c',40),'sha256:'||repeat('c',64),0,0,'SKIPPED_ERROR');
