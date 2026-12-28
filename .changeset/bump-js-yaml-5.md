---
"@goatly/mdx": patch
---

Read frontmatter with js-yaml 5, with the schema of gray-matter's js-yaml 3 as before: timestamps still become dates, and merge keys and the YAML 1.1 tags (`!!binary`, `!!omap`, `!!pairs`, `!!set`) still load. Quoted values and lists or objects in brackets may still go on in a line without indentation, which js-yaml 5 alone rejects.
