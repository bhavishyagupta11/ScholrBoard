// Delimit each component explicitly. Longer domain suffixes are valid in student and QA addresses.
export const emailPattern = /^[\w+]+(?:[.-][\w+]+)*@[\w-]+(?:\.[\w-]+)*\.[a-zA-Z]{2,63}$/;
