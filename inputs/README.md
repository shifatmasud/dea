Put HAR files here as `inputs/<slug>.har` (or `.har.gz`, or a folder `inputs/<slug>/` of parts). Then trigger the `decode` workflow with `har: inputs/<slug>.har`.
HAR files are only read by the workflow. DEA strips cookies, auth headers and tokens and never copies the HAR into the output repo. Delete the HAR after the decode if you like.
