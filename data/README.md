# Exam vocabulary

`exam-vocabulary.json` is generated from
[ECDICT](https://github.com/skywind3000/ECDICT), keeping entries tagged `cet4`,
`cet6`, `ielts` or `toefl`. The compact file also keeps word forms from ECDICT's
`exchange` column so inflected dialogue can be mapped back to its dictionary
headword.

The ECDICT data is licensed under the MIT License in
[ECDICT-LICENSE.txt](ECDICT-LICENSE.txt).

Rebuild the compact file after downloading `ecdict.csv` from ECDICT:

```powershell
node tools/build-exam-vocabulary.mjs "$env:TEMP\cinema-ecdict.csv"
```
